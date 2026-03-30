import { useEffect, useMemo, useRef, useState } from "react";
import {
  MapContainer,
  TileLayer,
  Marker,
  Popup,
  ZoomControl,
  useMap,
} from "react-leaflet";
import MarkerClusterGroup from "react-leaflet-cluster";
import L from "leaflet";
import Papa from "papaparse";

import {
  collection,
  addDoc,
  getDocs,
  query as fsQuery,
  where,
} from "firebase/firestore";
import { db } from "./firebase";

import "leaflet/dist/leaflet.css";
import "leaflet.markercluster/dist/MarkerCluster.css";
import "leaflet.markercluster/dist/MarkerCluster.Default.css";

/* -----------------------------
   Helpers
----------------------------- */

function normHeader(s) {
  return String(s || "")
    .toLowerCase()
    .trim()
    .replace(/\uFEFF/g, "")
    .replace(/[\s_-]+/g, " ")
    .replace(/[^\w\s%]/g, "")
    .trim();
}

function pickField(row, headerMap, candidates) {
  for (const c of candidates) {
    const key = headerMap[c];
    if (key && row[key] != null && String(row[key]).trim() !== "") return row[key];
  }
  return "";
}

function toNumber(x) {
  const n = Number(String(x ?? "").trim());
  return Number.isFinite(n) ? n : null;
}

function driveToDirect(url) {
  try {
    const u = new URL(url);

    if (u.hostname.includes("drive.google.com")) {
      const openId = u.searchParams.get("id");
      if (u.pathname === "/open" && openId) {
        return `https://drive.google.com/uc?export=view&id=${openId}`;
      }

      const m = u.pathname.match(/\/file\/d\/([^/]+)\//);
      if (m && m[1]) {
        return `https://drive.google.com/uc?export=view&id=${m[1]}`;
      }

      const ucId = u.searchParams.get("id");
      if (u.pathname === "/uc" && ucId) {
        return `https://drive.google.com/uc?export=view&id=${ucId}`;
      }
    }

    return url;
  } catch {
    return url;
  }
}

function dropboxToDirect(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes("dropbox.com")) {
      u.searchParams.delete("dl");
      u.searchParams.set("raw", "1");
      return u.toString();
    }
    return url;
  } catch {
    return url;
  }
}

function normalizeMediaUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";

  if (/^(data:|blob:)/i.test(s)) return s;
  if (s.startsWith("//")) return `https:${s}`;

  if (/^https?:\/\//i.test(s)) {
    const fixedDrive = driveToDirect(s);
    const fixedDropbox = dropboxToDirect(fixedDrive);
    return fixedDropbox;
  }

  if (s.startsWith("www.")) {
    const url = `https://${s}`;
    return dropboxToDirect(driveToDirect(url));
  }

  const url = `https://${s}`;
  return dropboxToDirect(driveToDirect(url));
}

function normalizeUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("www.")) return `https://${s}`;
  return `https://${s}`;
}

function labelForCategory(category) {
  const cat = String(category || "").toLowerCase().trim();
  if (cat.includes("veggie")) return "VE";
  if (cat.includes("vegan")) return "VF";
  return "";
}

function createPinIcon(label) {
  const bg =
    label === "VE"
      ? "#f4c542"
      : label === "VF"
      ? "#2e7d32"
      : "#2e7d32";

  return L.divIcon({
    className: "veggie-pin-marker",
    html: `
      <div style="
        position: relative;
        width: 22px;
        height: 32px;
      ">
        <div style="
          position: absolute;
          left: 50%;
          top: 0;
          width: 22px;
          height: 22px;
          background: ${bg};
          border-radius: 50% 50% 50% 0;
          transform: translateX(-50%) rotate(-45deg);
          border: 2px solid white;
          box-shadow: 0 3px 8px rgba(0,0,0,0.22);
          box-sizing: border-box;
        "></div>

        <div style="
          position: absolute;
          left: 50%;
          top: 5px;
          width: 8px;
          height: 8px;
          background: white;
          border-radius: 50%;
          transform: translateX(-50%);
          z-index: 2;
        "></div>
      </div>
    `,
    iconSize: [22, 32],
    iconAnchor: [11, 30],
    popupAnchor: [0, -28],
  });
}

function createUserLocationIcon() {
  return L.divIcon({
    className: "user-location-marker",
    html: `
      <div style="
        position: relative;
        width: 22px;
        height: 22px;
      ">
        <div style="
          position: absolute;
          inset: 0;
          border-radius: 50%;
          background: #2563eb;
          border: 3px solid white;
          box-shadow: 0 3px 10px rgba(0,0,0,0.28);
          box-sizing: border-box;
        "></div>
        <div style="
          position: absolute;
          left: 50%;
          top: 50%;
          width: 38px;
          height: 38px;
          border-radius: 50%;
          background: rgba(37,99,235,0.18);
          transform: translate(-50%, -50%);
        "></div>
      </div>
    `,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
    popupAnchor: [0, -12],
  });
}

function makeClusterIcon(cluster) {
  const count = cluster.getChildCount();
  return L.divIcon({
    html: `
      <div style="
        background: rgba(46,125,50,0.95);
        width:42px;height:42px;
        border-radius:50%;
        display:flex;align-items:center;justify-content:center;
        color:white;font-weight:900;
        border:3px solid white;
        box-shadow:0 6px 16px rgba(0,0,0,0.25);
      ">
        ${count}
      </div>
    `,
    className: "veggie-cluster",
    iconSize: L.point(42, 42),
  });
}

function useIsMobile(maxWidth = 900) {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(`(max-width:${maxWidth}px)`).matches : false
  );

  useEffect(() => {
    const mq = window.matchMedia(`(max-width:${maxWidth}px)`);
    const onChange = () => setIsMobile(mq.matches);
    onChange();
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, [maxWidth]);

  return isMobile;
}

/* -----------------------------
   Local photos (persisted)
----------------------------- */

const LS_PHOTOS_KEY = "veggieMap_userPhotos_v1";

function loadLocalPhotos() {
  try {
    const raw = localStorage.getItem(LS_PHOTOS_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? obj : {};
  } catch {
    return {};
  }
}

function saveLocalPhotos(mapObj) {
  try {
    localStorage.setItem(LS_PHOTOS_KEY, JSON.stringify(mapObj));
  } catch {}
}

/* -----------------------------
   Map helper for recentering
----------------------------- */

function RecenterMap({ center, zoom }) {
  const map = useMap();

  useEffect(() => {
    if (!center) return;
    map.flyTo(center, zoom ?? map.getZoom(), {
      animate: true,
      duration: 0.9,
    });
  }, [center, zoom, map]);

  return null;
}

/* -----------------------------
   Firestore reviews
----------------------------- */

async function fetchApprovedReviewsByPlace() {
  const snap = await getDocs(
    fsQuery(collection(db, "reviews"), where("status", "==", "approved"))
  );

  const byPlace = {};

  snap.forEach((docSnap) => {
    const data = docSnap.data();
    const pid = String(data.placeId || "").trim();
    if (!pid) return;
    if (!byPlace[pid]) byPlace[pid] = [];
    byPlace[pid].push({
      id: docSnap.id,
      ...data,
    });
  });

  Object.keys(byPlace).forEach((pid) => {
    byPlace[pid].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  });

  return byPlace;
}

/* -----------------------------
   Component
----------------------------- */

export default function MapView() {
  const isMobile = useIsMobile(900);
  const ATTRIBUTION_GUTTER = 64;

  const [places, setPlaces] = useState([]);

  const [queryText, setQueryText] = useState("");
  const [searchMode, setSearchMode] = useState("all");
  const [searchOpen, setSearchOpen] = useState(false);

  const [activeCategories, setActiveCategories] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detailTab, setDetailTab] = useState("overview");

  const mapRef = useRef(null);
  const markerRefs = useRef({});
  const clusterRef = useRef(null);
  const topUIRef = useRef(null);

  const [photoFailed, setPhotoFailed] = useState(false);
  const [menuFailed, setMenuFailed] = useState(false);

  const [addingReview, setAddingReview] = useState(false);
  const [submittingReview, setSubmittingReview] = useState(false);
  const [reviewMessage, setReviewMessage] = useState("");
  const [newReview, setNewReview] = useState({ author: "", rating: "", text: "" });

  const [localPhotosById, setLocalPhotosById] = useState(() =>
    typeof window !== "undefined" ? loadLocalPhotos() : {}
  );
  const fileInputRef = useRef(null);

  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewerSrc, setViewerSrc] = useState("");
  const [viewerScale, setViewerScale] = useState(1);

  const [userLocation, setUserLocation] = useState(null);
  const [userLocationError, setUserLocationError] = useState("");
  const [locatingUser, setLocatingUser] = useState(false);

  const [sheetY, setSheetY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef({ y: 0, startSheetY: 0 });
  const [maxSheetY, setMaxSheetY] = useState(520);

  function openViewer(src) {
    if (!src) return;
    setViewerSrc(src);
    setViewerScale(1);
    setViewerOpen(true);
  }

  function closeViewer() {
    setViewerOpen(false);
    setViewerSrc("");
    setViewerScale(1);
  }

  useEffect(() => {
    function recalc() {
      const h = typeof window !== "undefined" ? window.innerHeight : 800;
      setMaxSheetY(Math.max(260, Math.round(h * 0.78)));
    }
    recalc();
    window.addEventListener("resize", recalc);
    return () => window.removeEventListener("resize", recalc);
  }, []);

  useEffect(() => {
    if (searchOpen) setSheetY(0);
  }, [searchOpen]);

  function onSheetPointerDown(e) {
    setDragging(true);
    const clientY = e.touches?.[0]?.clientY ?? e.clientY ?? 0;
    dragStartRef.current = { y: clientY, startSheetY: sheetY };
  }

  function onSheetPointerMove(e) {
    if (!dragging) return;
    const clientY = e.touches?.[0]?.clientY ?? e.clientY ?? 0;
    const dy = clientY - dragStartRef.current.y;
    const next = Math.min(Math.max(dragStartRef.current.startSheetY + dy, 0), maxSheetY);
    setSheetY(next);
  }

  function onSheetPointerUp() {
    if (!dragging) return;
    setDragging(false);
    const closeThreshold = maxSheetY * 0.2;
    if (sheetY > closeThreshold) {
      setSearchOpen(false);
      setSheetY(0);
      return;
    }
    setSheetY(0);
  }

  useEffect(() => {
    async function loadData() {
      try {
        const res = await fetch("/Veggie%20Map%20Data.csv");
        if (!res.ok) throw new Error(`CSV not found or failed to load (${res.status})`);
        const text = await res.text();

        const parsed = Papa.parse(text, { header: true, skipEmptyLines: true });
        const data = parsed.data || [];

        const headers = (parsed.meta?.fields || []).filter(Boolean);
        const headerMap = {};
        for (const h of headers) headerMap[normHeader(h)] = h;

        const ID_CANDS = ["id", "restaurant id", "place id"];
        const NAME_CANDS = ["restaurants name", "restaurant name", "name", "restaurant", "restaurantsname"];
        const LOC_CANDS = ["location", "address", "full address", "street address"];
        const CAT_CANDS = ["category", "type"];
        const CITY_CANDS = ["city", "region", "area"];
        const URL_CANDS = ["url", "link", "maps url", "google url", "google maps", "googlemaps", "website"];
        const LAT_CANDS = ["latitude", "lat"];
        const LNG_CANDS = ["longitude", "lng", "lon", "long"];
        const PHOTO_CANDS = ["photo", "photo url", "image", "image url", "picture", "picture url"];
        const MENU_CANDS = ["menu", "menu url", "menu image", "menu image url"];
        const ABOUT_CANDS = ["about", "description", "notes"];
        const PHONE_CANDS = ["phone", "telephone"];
        const PRICE_CANDS = ["price", "price range"];
        const HOURS_CANDS = ["hours", "opening hours", "open hours"];
        const PERCENT_VEGAN_CANDS = [
          "percent vegan",
          "vegan percent",
          "vegan percentage",
          "% vegan",
          "percent vegan options",
          "vegan options percent",
        ];

        let reviewsByPlace = {};
        try {
          reviewsByPlace = await fetchApprovedReviewsByPlace();
        } catch (err) {
          console.error("Firestore reviews failed to load:", err);
          reviewsByPlace = {};
        }

        const localPhotos = typeof window !== "undefined" ? loadLocalPhotos() : {};
        setLocalPhotosById(localPhotos);

        const cleaned = data
          .map((row, i) => {
            const id = String(pickField(row, headerMap, ID_CANDS)).trim() || String(i);

            const name = String(pickField(row, headerMap, NAME_CANDS)).trim();
            const location = String(pickField(row, headerMap, LOC_CANDS)).trim();
            const category = String(pickField(row, headerMap, CAT_CANDS)).trim();
            const city = String(pickField(row, headerMap, CITY_CANDS)).trim();
            const urlRaw = String(pickField(row, headerMap, URL_CANDS)).trim();

            const lat = toNumber(pickField(row, headerMap, LAT_CANDS));
            const lng = toNumber(pickField(row, headerMap, LNG_CANDS));
            if (lat == null || lng == null) return null;

            const photoUrl = normalizeMediaUrl(pickField(row, headerMap, PHOTO_CANDS));
            const menuUrl = normalizeMediaUrl(pickField(row, headerMap, MENU_CANDS));
            const about = String(pickField(row, headerMap, ABOUT_CANDS)).trim();
            const phone = String(pickField(row, headerMap, PHONE_CANDS)).trim();
            const price = String(pickField(row, headerMap, PRICE_CANDS)).trim();
            const hours = String(pickField(row, headerMap, HOURS_CANDS)).trim();
            const percentVegan = String(pickField(row, headerMap, PERCENT_VEGAN_CANDS)).trim();

            return {
              id,
              name: name || "(Missing name)",
              location,
              category,
              city,
              url: normalizeUrl(urlRaw),
              lat,
              lng,
              _label: labelForCategory(category),
              photoUrl,
              menuUrl,
              about,
              phone,
              price,
              hours,
              percentVegan,
              reviews: reviewsByPlace[id] || [],
            };
          })
          .filter(Boolean);

        setPlaces(cleaned);
      } catch (err) {
        console.error("CSV / Firestore load error:", err);
        setPlaces([]);
      }
    }

    loadData();
  }, []);

  useEffect(() => {
    if (!searchOpen) return;

    const onPointerDownCapture = (e) => {
      const el = topUIRef.current;
      if (!el) return;
      if (!el.contains(e.target)) setSearchOpen(false);
    };

    const onKeyDown = (e) => {
      if (e.key === "Escape") setSearchOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDownCapture, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDownCapture, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [searchOpen]);

  const iconsByLabel = useMemo(() => {
    return {
      VE: createPinIcon("VE"),
      VF: createPinIcon("VF"),
      "": createPinIcon(""),
    };
  }, []);

  const userLocationIcon = useMemo(() => createUserLocationIcon(), []);

  function getClusterGroup() {
    return clusterRef.current?.leafletElement || clusterRef.current || null;
  }

  function getMap() {
    return mapRef.current?.leafletElement || mapRef.current;
  }

  function computeStats(place) {
    const reviews = Array.isArray(place?.reviews) ? place.reviews : [];
    const rated = reviews.filter((r) => typeof r?.rating === "number" && Number.isFinite(r.rating));

    const displayCount = reviews.length;
    const displayRating =
      rated.length > 0 ? rated.reduce((sum, r) => sum + r.rating, 0) / rated.length : null;

    return { displayCount, displayRating };
  }

  function focusOn(p) {
    const map = getMap();
    if (!map) return;

    try {
      map.invalidateSize();
    } catch {}

    const targetZoom = 17;

    requestAnimationFrame(() => {
      map.flyTo([p.lat, p.lng], targetZoom, { animate: true, duration: 0.6 });
    });

    window.setTimeout(() => {
      const marker = markerRefs.current[p.id];
      if (!marker) return;

      const clusterGroup = getClusterGroup();
      const currentZoom = map.getZoom();

      if (
        clusterGroup &&
        typeof clusterGroup.zoomToShowLayer === "function" &&
        currentZoom < 17
      ) {
        clusterGroup.zoomToShowLayer(marker, () => marker.openPopup());
        return;
      }

      marker.openPopup();
    }, 650);
  }

  function handleUseMyLocation() {
    setUserLocationError("");

    if (typeof window === "undefined" || !navigator.geolocation) {
      setUserLocationError("Geolocation is not supported on this device/browser.");
      return;
    }

    setLocatingUser(true);

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const lat = position?.coords?.latitude;
        const lng = position?.coords?.longitude;

        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          setUserLocationError("Could not read your location.");
          setLocatingUser(false);
          return;
        }

        setUserLocation({ lat, lng });
        setLocatingUser(false);

        const map = getMap();
        if (map) {
          map.flyTo([lat, lng], 14, { animate: true, duration: 0.9 });
        }
      },
      (err) => {
        console.error("Geolocation error:", err);
        if (err?.code === 1) {
          setUserLocationError("Location permission was denied.");
        } else if (err?.code === 2) {
          setUserLocationError("Location is unavailable right now.");
        } else if (err?.code === 3) {
          setUserLocationError("Location request timed out.");
        } else {
          setUserLocationError("Unable to get your location.");
        }
        setLocatingUser(false);
      },
      {
        enableHighAccuracy: false,
        timeout: 10000,
        maximumAge: 300000,
      }
    );
  }

  function clearUserLocation() {
    setUserLocation(null);
    setUserLocationError("");
  }

  function toggleCategory(val) {
    setActiveCategories((prev) => {
      const has = prev.includes(val);
      if (has) return prev.filter((x) => x !== val);
      return [...prev, val];
    });
  }

  const filtered = useMemo(() => {
    const q = queryText.trim().toLowerCase();

    return places.filter((p) => {
      if (activeCategories.length > 0) {
        const cat = String(p.category || "").toLowerCase();
        const matchesAny = activeCategories.some((f) => {
          if (f === "veggie") return cat.includes("veggie");
          if (f === "vegan") return cat.includes("vegan");
          return false;
        });
        if (!matchesAny) return false;
      }

      if (!q) return true;

      const name = String(p.name || "").toLowerCase();
      const city = String(p.city || "").toLowerCase();
      const addr = String(p.location || "").toLowerCase();
      const reviews = Array.isArray(p.reviews) ? p.reviews : [];

      const reviewSearchText = reviews
        .map((r) => `${r.author || ""} ${r.text || ""}`)
        .join(" ")
        .toLowerCase();

      if (searchMode === "restaurant") return name.includes(q);
      if (searchMode === "region") return city.includes(q) || addr.includes(q);
      if (searchMode === "reviews") return reviewSearchText.includes(q);

      return (
        name.includes(q) ||
        city.includes(q) ||
        addr.includes(q) ||
        reviewSearchText.includes(q)
      );
    });
  }, [places, queryText, searchMode, activeCategories]);

  function selectPlace(p) {
    setSelected(p);
    setDetailTab("overview");
    setSearchOpen(false);
    setSheetY(0);

    setPhotoFailed(false);
    setMenuFailed(false);
    setAddingReview(false);
    setSubmittingReview(false);
    setReviewMessage("");
    setNewReview({ author: "", rating: "", text: "" });

    focusOn(p);
  }

  function goBackToSearch() {
    setSelected(null);
    setDetailTab("overview");
    setSearchOpen(false);
    setSheetY(0);
  }

  async function submitReview() {
    if (!selected || submittingReview) return;

    const text = String(newReview.text || "").trim();
    if (!text) {
      setReviewMessage("Please write a review first.");
      return;
    }

    const author = String(newReview.author || "").trim();
    const ratingNum = Number(String(newReview.rating || "").trim());
    const rating =
      Number.isFinite(ratingNum) && ratingNum >= 0 && ratingNum <= 5 ? ratingNum : null;

    const reviewObj = {
      placeId: selected.id,
      placeName: selected.name,
      author,
      rating,
      text,
      status: "pending",
      createdAt: Date.now(),
    };

    try {
      setSubmittingReview(true);
      setReviewMessage("");

      await addDoc(collection(db, "reviews"), reviewObj);

      setAddingReview(false);
      setNewReview({ author: "", rating: "", text: "" });
      setReviewMessage("Review submitted and waiting for approval.");
    } catch (err) {
      console.error("Failed to save review:", err);
      setReviewMessage("Could not submit review. Check Firestore rules below.");
    } finally {
      setSubmittingReview(false);
    }
  }

  async function onUploadPhotos(files) {
    if (!selected || !files || files.length === 0) return;

    const id = selected.id;

    const readFile = (file) =>
      new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.readAsDataURL(file);
      });

    const imgs = [];
    for (const f of Array.from(files).slice(0, 6)) {
      if (!f.type.startsWith("image/")) continue;
      const dataUrl = await readFile(f);
      if (dataUrl) imgs.push({ src: dataUrl, ts: Date.now() });
    }
    if (imgs.length === 0) return;

    setLocalPhotosById((prev) => {
      const next = { ...prev };
      const arr = Array.isArray(next[id]) ? next[id] : [];
      next[id] = [...imgs, ...arr].slice(0, 60);
      saveLocalPhotos(next);
      return next;
    });
  }

  const SearchBar = (
    <div style={styles.searchBar}>
      <span style={styles.searchIcon}>🔍</span>
      <input
        value={queryText}
        onChange={(e) => setQueryText(e.target.value)}
        onFocus={() => {
          setSearchOpen(true);
          setSelected(null);
        }}
        onClick={() => {
          setSearchOpen(true);
          setSelected(null);
        }}
        placeholder="Search…"
        style={styles.searchInput}
      />
      {queryText && (
        <button type="button" onClick={() => setQueryText("")} style={styles.clearX} title="Clear">
          ×
        </button>
      )}
    </div>
  );

  const LocationControls = (
    <div style={styles.locationControls}>
      <button
        type="button"
        onClick={handleUseMyLocation}
        style={styles.locationBtn}
        disabled={locatingUser}
      >
        {locatingUser ? "Finding location..." : "Use My Location"}
      </button>

      {userLocation && (
        <button type="button" onClick={clearUserLocation} style={styles.locationClearBtn}>
          Clear
        </button>
      )}
    </div>
  );

  const LocationStatus = userLocationError ? (
    <div style={styles.locationError}>{userLocationError}</div>
  ) : userLocation ? (
    <div style={styles.locationSuccess}>Using your current location for this session only.</div>
  ) : null;

  const FiltersAndResults = (
    <>
      <div style={styles.dropdownHeader}>
        <div>
          Results <span style={styles.count}>({filtered.length})</span>
        </div>
        <button type="button" onClick={() => setSearchOpen(false)} style={styles.closeDropBtn} title="Close">
          ✕
        </button>
      </div>

      <div style={styles.filterInner}>
        {LocationControls}
        {LocationStatus}

        <div style={{ ...styles.filterSectionTitle, marginTop: 10 }}>Search by</div>
        <div style={styles.modeRow}>
          {[
            ["all", "All"],
            ["restaurant", "Restaurant"],
            ["region", "City/Region"],
            ["reviews", "Reviews"],
          ].map(([val, label]) => {
            const active = searchMode === val;
            return (
              <button
                key={val}
                type="button"
                onClick={() => setSearchMode(val)}
                style={{ ...styles.modeBtn, ...(active ? styles.modeBtnActive : null) }}
              >
                {label}
              </button>
            );
          })}
        </div>

        <div style={{ ...styles.filterSectionTitle, marginTop: 10 }}>Category</div>
        <div style={styles.chipsRow}>
          {[
            ["veggie", "Veggie"],
            ["vegan", "Vegan-friendly"],
          ].map(([val, label]) => {
            const active = activeCategories.includes(val);
            return (
              <button
                key={val}
                type="button"
                onClick={() => toggleCategory(val)}
                style={{ ...styles.chip, ...(active ? styles.chipActive : null) }}
              >
                {label}
              </button>
            );
          })}

          {activeCategories.length > 0 && (
            <button type="button" onClick={() => setActiveCategories([])} style={styles.clearFiltersBtn}>
              Clear
            </button>
          )}
        </div>
      </div>

      <div style={styles.resultsList}>
        {filtered.length === 0 ? (
          <div style={styles.empty}>No matches.</div>
        ) : (
          filtered.slice(0, 200).map((p) => (
            <button key={p.id} type="button" style={styles.resultItem} onClick={() => selectPlace(p)}>
              <div style={styles.resultTop}>
                <div style={styles.resultName}>{p.name}</div>
                <div style={styles.resultBadge}>{p._label || ""}</div>
              </div>
              {p.location && <div style={styles.resultAddr}>{p.location}</div>}
              {searchMode === "reviews" && Array.isArray(p.reviews) && p.reviews.length > 0 && (
                <div style={styles.resultReviewPreview}>
                  {p.reviews[0]?.text || ""}
                </div>
              )}
            </button>
          ))
        )}
      </div>
    </>
  );

  const mobileSheetStyle = useMemo(() => {
    const t = `translateY(${sheetY}px)`;
    return {
      ...styles.mobileSheet,
      transform: t,
      transition: dragging ? "none" : "transform 220ms cubic-bezier(0.2, 0.9, 0.2, 1)",
      touchAction: "none",
    };
  }, [sheetY, dragging]);

  const DetailTabs = selected ? (
    <div style={styles.detailTabsRow}>
      {[
        ["overview", "Overview"],
        ["menu", "Menu"],
        ["reviews", "Reviews"],
        ["photos", "Photos"],
      ].map(([key, label]) => {
        const active = detailTab === key;
        return (
          <button
            key={key}
            type="button"
            onClick={() => setDetailTab(key)}
            style={{ ...styles.detailTabBtn, ...(active ? styles.detailTabBtnActive : null) }}
          >
            {label}
          </button>
        );
      })}
    </div>
  ) : null;

  const DetailBody = selected ? (
    <div style={styles.detailBody}>
      {detailTab === "overview" && (
        <>
          {selected.hours && (
            <div style={styles.detailRow}>
              <div style={styles.detailKey}>Open Hours</div>
              <div style={styles.detailVal}>{selected.hours}</div>
            </div>
          )}

          {selected.percentVegan && (
            <div style={styles.detailRow}>
              <div style={styles.detailKey}>Percent Vegan</div>
              <div style={styles.detailVal}>{selected.percentVegan}</div>
            </div>
          )}

          <div style={styles.detailRow}>
            <div style={styles.detailKey}>Category</div>
            <div style={styles.detailVal}>{selected.category || "—"}</div>
          </div>

          {(() => {
            const { displayCount, displayRating } = computeStats(selected);
            const hasInfo = displayCount > 0 || selected.price;

            if (!hasInfo) return null;

            return (
              <div style={styles.detailRow}>
                <div style={styles.detailKey}>Info</div>
                <div style={styles.detailVal}>
                  {displayRating != null ? `${displayRating.toFixed(1)} ★` : "— ★"}
                  {` (${displayCount})`}
                  {selected.price ? ` • ${selected.price}` : ""}
                </div>
              </div>
            );
          })()}

          {selected.location && (
            <div style={styles.detailRow}>
              <div style={styles.detailKey}>Address</div>
              <div style={styles.detailVal}>{selected.location}</div>
            </div>
          )}

          {selected.phone && (
            <div style={styles.detailRow}>
              <div style={styles.detailKey}>Phone</div>
              <div style={styles.detailVal}>{selected.phone}</div>
            </div>
          )}

          <div style={styles.detailActionsRow}>
            {selected.url ? (
              <a href={selected.url} target="_blank" rel="noreferrer" style={styles.detailPrimaryBtn}>
                Open in Maps →
              </a>
            ) : (
              <div style={{ ...styles.detailPrimaryBtn, opacity: 0.5 }}>No link</div>
            )}

            {isMobile ? (
              <button type="button" style={styles.detailBtn} onClick={goBackToSearch}>
                Close
              </button>
            ) : (
              <button type="button" style={styles.detailBtn} onClick={() => setSelected(null)}>
                Close
              </button>
            )}
          </div>
        </>
      )}

      {detailTab === "menu" && (
        <>
          <div style={styles.sectionTitle}>Menu</div>
          {selected.menuUrl && !menuFailed ? (
            <>
              <div style={styles.menuWrap} onClick={() => openViewer(selected.menuUrl)} role="button" tabIndex={0}>
                <img
                  src={selected.menuUrl}
                  alt="Menu"
                  style={styles.menuImg}
                  onError={() => setMenuFailed(true)}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              </div>
              <div style={styles.imageLinkHint}>Tap to zoom</div>
            </>
          ) : (
            <div style={styles.placeholderBox}>
              <div style={styles.placeholderTitle}>Menu image goes here</div>
              <div style={styles.placeholderText}>
                Add a <b>menu</b> / <b>menu url</b> column with a <b>direct</b> image link (or public Drive/Dropbox).
              </div>
            </div>
          )}
        </>
      )}

      {detailTab === "reviews" && (
        <>
          <div style={styles.sectionTitleRow}>
            <div style={styles.sectionTitle}>Reviews</div>
            <button type="button" style={styles.addReviewBtn} onClick={() => setAddingReview((v) => !v)}>
              + Add review
            </button>
          </div>

          {addingReview && (
            <div style={styles.addReviewCard}>
              <div style={styles.addReviewGrid}>
                <input
                  value={newReview.author}
                  onChange={(e) => setNewReview((p) => ({ ...p, author: e.target.value }))}
                  placeholder="Your name (optional)"
                  style={styles.addInput}
                />
                <input
                  value={newReview.rating}
                  onChange={(e) => setNewReview((p) => ({ ...p, rating: e.target.value }))}
                  placeholder="Rating 0–5 (optional)"
                  inputMode="decimal"
                  style={styles.addInput}
                />
              </div>
              <textarea
                value={newReview.text}
                onChange={(e) => setNewReview((p) => ({ ...p, text: e.target.value }))}
                placeholder="Write your review…"
                rows={3}
                style={styles.addTextarea}
              />
              <div style={styles.addReviewActions}>
                <button type="button" style={styles.addCancelBtn} onClick={() => setAddingReview(false)}>
                  Cancel
                </button>
                <button type="button" style={styles.addSubmitBtn} onClick={submitReview} disabled={submittingReview}>
                  {submittingReview ? "Posting..." : "Post"}
                </button>
              </div>
              <div style={styles.addReviewHint}>Reviews are submitted publicly and appear after approval.</div>
              {reviewMessage && <div style={styles.reviewMessage}>{reviewMessage}</div>}
            </div>
          )}

          {!addingReview && reviewMessage && (
            <div style={styles.reviewMessageStandalone}>{reviewMessage}</div>
          )}

          {selected.reviews && selected.reviews.length > 0 ? (
            <div style={styles.reviewsList}>
              {selected.reviews.slice(0, 50).map((r, idx) => (
                <div key={r.id || idx} style={styles.reviewCard}>
                  <div style={styles.reviewTop}>
                    <div style={styles.reviewAuthor}>{r.author || "Anonymous"}</div>
                    <div style={styles.reviewRating}>{r.rating != null ? `${r.rating}★` : ""}</div>
                  </div>
                  <div style={styles.reviewText}>{r.text}</div>
                </div>
              ))}
            </div>
          ) : (
            <div style={styles.placeholderBox}>
              <div style={styles.placeholderTitle}>No approved reviews yet</div>
              <div style={styles.placeholderText}>Be the first to submit one.</div>
            </div>
          )}
        </>
      )}

      {detailTab === "photos" && (
        <>
          <div style={styles.sectionTitleRow}>
            <div style={styles.sectionTitle}>Photos</div>

            <button type="button" style={styles.addPhotoBtn} onClick={() => fileInputRef.current?.click()}>
              + Upload
            </button>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                const files = e.target.files;
                onUploadPhotos(files);
                e.target.value = "";
              }}
            />
          </div>

          {(() => {
            const localArr = selected ? localPhotosById[selected.id] || [] : [];
            const combined = [...(selected.photoUrl ? [{ src: selected.photoUrl, ts: 0 }] : []), ...localArr];

            if (combined.length === 0) {
              return (
                <div style={styles.placeholderBox}>
                  <div style={styles.placeholderTitle}>No photos yet</div>
                  <div style={styles.placeholderText}>Add some with “Upload”. Saved on this device only for now.</div>
                </div>
              );
            }

            return (
              <div style={styles.galleryGrid}>
                {combined.slice(0, 60).map((ph, idx) => (
                  <button key={idx} type="button" style={styles.galleryItemBtn} onClick={() => openViewer(ph.src)}>
                    <img src={ph.src} alt="Photo" style={styles.galleryImg} loading="lazy" />
                  </button>
                ))}
              </div>
            );
          })()}
        </>
      )}
    </div>
  ) : null;

  const PlaceDetailCard = selected ? (
    <div
      style={
        isMobile
          ? {
              ...styles.detailSheet,
              bottom: `calc(env(safe-area-inset-bottom) + ${ATTRIBUTION_GUTTER}px)`,
            }
          : styles.detailCard
      }
      onClick={(e) => e.stopPropagation()}
    >
      <div style={styles.heroWrap}>
        {selected.photoUrl && !photoFailed ? (
          <img
            src={selected.photoUrl}
            alt={selected.name}
            style={styles.heroImg}
            onError={() => setPhotoFailed(true)}
            onClick={() => openViewer(selected.photoUrl)}
            loading="lazy"
            referrerPolicy="no-referrer"
          />
        ) : (
          <div style={styles.heroPlaceholder}>
            <div style={styles.heroPlaceholderTitle}>Photo</div>
            <div style={styles.heroPlaceholderText}>
              Add a “photo / photo url” column with a <b>direct</b> image link (or public Drive/Dropbox).
            </div>
          </div>
        )}

        {isMobile && (
          <button type="button" style={styles.heroBackBtn} onClick={goBackToSearch}>
            ← Close
          </button>
        )}
      </div>

      <div style={styles.detailHeader}>
        <div style={styles.detailTitleRow}>
          <div style={styles.detailTitle}>{selected.name}</div>
          <div style={styles.detailBadge}>{selected._label || ""}</div>
        </div>
        <div style={styles.detailSub}>
          {selected.city ? selected.city : " "}
          {selected.category ? ` • ${selected.category}` : ""}
        </div>
      </div>

      {DetailTabs}
      {DetailBody}
    </div>
  ) : null;

  return (
    <div style={styles.page}>
      <style>{`
        .leaflet-tile { filter: saturate(1.15) contrast(1.05) brightness(1.02); }
      `}</style>

      {viewerOpen && (
        <div
          style={styles.viewerOverlay}
          onClick={closeViewer}
          onWheel={(e) => {
            e.preventDefault();
            const delta = e.deltaY > 0 ? -0.1 : 0.1;
            setViewerScale((s) => Math.min(4, Math.max(1, +(s + delta).toFixed(2))));
          }}
        >
          <button
            type="button"
            style={styles.viewerClose}
            onClick={(e) => {
              e.stopPropagation();
              closeViewer();
            }}
          >
            ✕
          </button>

          <div style={styles.viewerControls} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              style={styles.viewerBtn}
              onClick={() => setViewerScale((s) => Math.max(1, +(s - 0.25).toFixed(2)))}
            >
              −
            </button>
            <div style={{ fontWeight: 900, opacity: 0.9 }}>{Math.round(viewerScale * 100)}%</div>
            <button
              type="button"
              style={styles.viewerBtn}
              onClick={() => setViewerScale((s) => Math.min(4, +(s + 0.25).toFixed(2)))}
            >
              +
            </button>
          </div>

          <img
            src={viewerSrc}
            alt="Preview"
            style={{
              maxWidth: "96vw",
              maxHeight: "86vh",
              transform: `scale(${viewerScale})`,
              transition: "transform 80ms linear",
            }}
            onClick={(e) => e.stopPropagation()}
            draggable={false}
            referrerPolicy="no-referrer"
          />
        </div>
      )}

      {!isMobile && (
        <div ref={topUIRef} style={styles.topUI} onClick={(e) => e.stopPropagation()}>
          <div style={styles.searchRow}>{SearchBar}</div>
          {searchOpen && !selected && <div style={styles.dropdownPanel}>{FiltersAndResults}</div>}
        </div>
      )}

      {isMobile && !selected && (
        <div ref={topUIRef} style={styles.mobileOverlay} onClick={(e) => e.stopPropagation()}>
          {!searchOpen && (
            <div
              style={{
                ...styles.mobileBottomBar,
                bottom: `calc(env(safe-area-inset-bottom) + ${ATTRIBUTION_GUTTER}px)`,
              }}
            >
              <button
                type="button"
                style={styles.mobileSearchPill}
                onClick={() => {
                  setSearchOpen(true);
                  setSelected(null);
                }}
              >
                <span style={{ marginRight: 10 }}>🔍</span>
                <span style={{ opacity: queryText ? 1 : 0.75, fontWeight: 900 }}>
                  {queryText ? queryText : "Search…"}
                </span>
              </button>
            </div>
          )}

          {searchOpen && (
            <div
              style={mobileSheetStyle}
              onMouseMove={onSheetPointerMove}
              onMouseUp={onSheetPointerUp}
              onMouseLeave={onSheetPointerUp}
              onTouchMove={onSheetPointerMove}
              onTouchEnd={onSheetPointerUp}
              onTouchCancel={onSheetPointerUp}
            >
              <div
                style={styles.sheetHandleWrap}
                onMouseDown={onSheetPointerDown}
                onTouchStart={onSheetPointerDown}
              >
                <div style={styles.sheetHandle} />
              </div>

              <div style={{ padding: 12 }}>{SearchBar}</div>
              <div style={styles.mobileSheetInner}>{FiltersAndResults}</div>
            </div>
          )}
        </div>
      )}

      {PlaceDetailCard}

      <div style={styles.mapWrap}>
        <MapContainer
          ref={mapRef}
          center={[37.9838, 23.7275]}
          zoom={7}
          minZoom={6}
          maxZoom={18}
          zoomControl={false}
          style={{ height: "100%", width: "100%" }}
        >
          <ZoomControl position="topright" />

          <TileLayer
            attribution="Tiles © Esri"
            url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
          />
          <TileLayer
            attribution="Labels © Esri"
            url="https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"
            pane="overlayPane"
          />

          {userLocation && <RecenterMap center={[userLocation.lat, userLocation.lng]} zoom={14} />}

          {userLocation && (
            <Marker position={[userLocation.lat, userLocation.lng]} icon={userLocationIcon}>
              <Popup>
                <div style={{ minWidth: 160 }}>
                  <div style={{ fontWeight: 900, fontSize: 14 }}>Your location</div>
                  <div style={{ marginTop: 8, fontSize: 12, opacity: 0.9 }}>
                    Used only for this session.
                  </div>
                </div>
              </Popup>
            </Marker>
          )}

          <MarkerClusterGroup
            ref={clusterRef}
            chunkedLoading
            spiderfyOnMaxZoom={false}
            showCoverageOnHover={false}
            removeOutsideVisibleBounds={false}
            maxClusterRadius={40}
            disableClusteringAtZoom={17}
            iconCreateFunction={makeClusterIcon}
          >
            {filtered.map((p) => (
              <Marker
                key={p.id}
                position={[p.lat, p.lng]}
                icon={iconsByLabel[p._label] ?? iconsByLabel[""]}
                eventHandlers={{ click: () => selectPlace(p) }}
                ref={(ref) => {
                  if (ref) markerRefs.current[p.id] = ref;
                }}
              >
                <Popup>
                  <div style={{ minWidth: 220 }}>
                    <div style={{ fontWeight: 900, fontSize: 14 }}>{p.name}</div>
                    {p.location && <div style={{ marginTop: 8, fontSize: 12, opacity: 0.9 }}>{p.location}</div>}
                    {(!selected || selected.id !== p.id) && (
                      <div style={{ marginTop: 10 }}>
                        <button
                          type="button"
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "#2e7d32",
                            fontWeight: 900,
                            padding: 0,
                            cursor: "pointer",
                          }}
                          onClick={() => selectPlace(p)}
                        >
                          Open details →
                        </button>
                      </div>
                    )}
                  </div>
                </Popup>
              </Marker>
            ))}
          </MarkerClusterGroup>
        </MapContainer>
      </div>
    </div>
  );
}

/* -----------------------------
   Styles
----------------------------- */

const styles = {
  page: {
    height: "100dvh",
    width: "100vw",
    position: "relative",
    overflow: "hidden",
    background: "#f6faf6",
  },
  mapWrap: { position: "absolute", inset: 0 },

  topUI: {
    position: "absolute",
    zIndex: 2000,
    top: 12,
    left: 12,
    right: "auto",
    width: "min(440px, calc(100vw - 24px))",
  },
  searchRow: { display: "flex", gap: 10, alignItems: "center" },

  searchBar: {
    flex: 1,
    display: "flex",
    alignItems: "center",
    gap: 10,
    background: "rgba(255,255,255,0.95)",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 16,
    padding: "10px 12px",
    boxShadow: "0 10px 26px rgba(0,0,0,0.18)",
    backdropFilter: "blur(10px)",
  },
  searchIcon: { fontSize: 16, opacity: 0.75 },
  searchInput: {
    flex: 1,
    border: "none",
    outline: "none",
    fontSize: 15,
    background: "transparent",
    color: "#0f2b16",
  },
  clearX: {
    width: 28,
    height: 28,
    borderRadius: 999,
    border: "none",
    background: "rgba(0,0,0,0.06)",
    cursor: "pointer",
    fontSize: 18,
    lineHeight: "28px",
    color: "rgba(0,0,0,0.55)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
  },

  dropdownPanel: {
    marginTop: 10,
    background: "rgba(255,255,255,0.97)",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 16,
    boxShadow: "0 14px 34px rgba(0,0,0,0.22)",
    overflow: "hidden",
    backdropFilter: "blur(10px)",
  },

  dropdownHeader: {
    padding: "10px 12px",
    fontWeight: 1000,
    fontSize: 13,
    color: "#0f2b16",
    borderBottom: "1px solid rgba(0,0,0,0.08)",
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
  },

  closeDropBtn: {
    border: "none",
    background: "rgba(0,0,0,0.06)",
    width: 32,
    height: 32,
    borderRadius: 999,
    cursor: "pointer",
    fontWeight: 1000,
    color: "rgba(0,0,0,0.55)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    lineHeight: 1,
  },

  count: { opacity: 0.7, fontWeight: 900 },

  filterInner: { padding: 12, borderBottom: "1px solid rgba(0,0,0,0.08)" },

  locationControls: {
    display: "flex",
    gap: 8,
    alignItems: "center",
    flexWrap: "wrap",
    marginBottom: 8,
  },
  locationBtn: {
    border: "1px solid rgba(37,99,235,0.28)",
    background: "rgba(37,99,235,0.10)",
    color: "#1747a6",
    padding: "9px 12px",
    borderRadius: 999,
    fontWeight: 1000,
    cursor: "pointer",
  },
  locationClearBtn: {
    border: "1px solid rgba(0,0,0,0.12)",
    background: "white",
    color: "#0f2b16",
    padding: "9px 12px",
    borderRadius: 999,
    fontWeight: 1000,
    cursor: "pointer",
  },
  locationError: {
    marginBottom: 10,
    fontSize: 12,
    padding: "10px 10px",
    borderRadius: 12,
    background: "rgba(220,38,38,0.08)",
    border: "1px solid rgba(220,38,38,0.18)",
    color: "#7f1d1d",
  },
  locationSuccess: {
    marginBottom: 10,
    fontSize: 12,
    padding: "10px 10px",
    borderRadius: 12,
    background: "rgba(37,99,235,0.08)",
    border: "1px solid rgba(37,99,235,0.18)",
    color: "#1747a6",
  },

  filterSectionTitle: {
    fontWeight: 1000,
    fontSize: 12,
    color: "#0f2b16",
    marginBottom: 8,
  },

  modeRow: { display: "flex", gap: 8, flexWrap: "wrap" },
  modeBtn: {
    border: "1px solid rgba(46,125,50,0.20)",
    background: "rgba(255,255,255,0.92)",
    padding: "8px 12px",
    borderRadius: 999,
    fontWeight: 900,
    fontSize: 12,
    cursor: "pointer",
    color: "#114d1f",
  },
  modeBtnActive: {
    background: "#2e7d32",
    color: "white",
    border: "1px solid rgba(46,125,50,0.40)",
  },

  chipsRow: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" },
  chip: {
    border: "1px solid rgba(0,0,0,0.12)",
    background: "rgba(255,255,255,0.92)",
    padding: "8px 12px",
    borderRadius: 999,
    fontWeight: 900,
    fontSize: 12,
    cursor: "pointer",
    color: "#0f2b16",
  },
  chipActive: {
    background: "#e8f5e9",
    border: "1px solid rgba(46,125,50,0.35)",
    color: "#114d1f",
  },
  clearFiltersBtn: {
    border: "1px solid rgba(46,125,50,0.20)",
    background: "white",
    padding: "8px 12px",
    borderRadius: 999,
    fontWeight: 1000,
    cursor: "pointer",
    color: "#2e7d32",
  },

  resultsList: {
    flex: 1,
    overflowY: "auto",
    padding: 10,
    display: "flex",
    flexDirection: "column",
    gap: 10,
    WebkitOverflowScrolling: "touch",
  },

  resultItem: {
    textAlign: "left",
    background: "white",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 16,
    padding: 14,
    cursor: "pointer",
    color: "#0f2b16",
  },
  resultTop: {
    display: "flex",
    justifyContent: "space-between",
    gap: 10,
    alignItems: "flex-start",
    marginBottom: 6,
  },
  resultName: { fontWeight: 1000, fontSize: 14 },
  resultBadge: {
    minWidth: 44,
    textAlign: "right",
    fontWeight: 1000,
    fontSize: 18,
    color: "#2e7d32",
    letterSpacing: 0.5,
    lineHeight: 1,
  },
  resultAddr: { fontSize: 12.5, opacity: 0.9 },
  resultReviewPreview: {
    marginTop: 8,
    fontSize: 12,
    lineHeight: 1.35,
    opacity: 0.82,
    display: "-webkit-box",
    WebkitLineClamp: 2,
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
  },
  empty: { padding: 10, fontSize: 13, opacity: 0.75 },

  mobileOverlay: {
    position: "absolute",
    zIndex: 2500,
    inset: 0,
    pointerEvents: "none",
  },
  mobileBottomBar: {
    position: "absolute",
    left: 12,
    right: 12,
    bottom: "calc(env(safe-area-inset-bottom) + 64px)",
    pointerEvents: "auto",
  },
  mobileSearchPill: {
    width: "100%",
    border: "1px solid rgba(0,0,0,0.10)",
    background: "rgba(255,255,255,0.96)",
    borderRadius: 999,
    padding: "14px 16px",
    boxShadow: "0 16px 40px rgba(0,0,0,0.25)",
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-start",
    fontSize: 15,
    color: "#0f2b16",
    pointerEvents: "auto",
  },
  mobileSheet: {
    position: "absolute",
    inset: 0,
    height: "100dvh",
    background: "rgba(255,255,255,0.985)",
    boxShadow: "0 -20px 50px rgba(0,0,0,0.28)",
    pointerEvents: "auto",
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    borderRadius: 0,
  },
  sheetHandleWrap: {
    height: 22,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: 8,
    paddingBottom: 6,
    cursor: "grab",
    background: "rgba(255,255,255,0.98)",
  },
  sheetHandle: {
    width: 54,
    height: 6,
    borderRadius: 999,
    background: "rgba(0,0,0,0.18)",
  },
  mobileSheetInner: {
    flex: 1,
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    paddingBottom: "calc(env(safe-area-inset-bottom) + 10px)",
  },

  detailCard: {
    position: "absolute",
    zIndex: 2600,
    top: 12,
    left: 12,
    right: 12,
    maxWidth: 560,
    background: "rgba(255,255,255,0.98)",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 18,
    boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
    overflow: "hidden",
    backdropFilter: "blur(10px)",
  },
  detailSheet: {
    position: "absolute",
    zIndex: 2600,
    left: 12,
    right: 12,
    top: 12,
    bottom: "calc(env(safe-area-inset-bottom) + 64px)",
    background: "rgba(255,255,255,0.98)",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 18,
    boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
    overflow: "hidden",
    backdropFilter: "blur(10px)",
    display: "flex",
    flexDirection: "column",
  },

  heroWrap: { position: "relative", width: "100%", height: 190, background: "#0b1a10", flexShrink: 0 },
  heroImg: {
    width: "100%",
    height: "100%",
    objectFit: "contain",
    background: "#0b1a10",
    display: "block",
    cursor: "zoom-in",
  },
  heroPlaceholder: {
    height: "100%",
    width: "100%",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    color: "rgba(255,255,255,0.82)",
    gap: 6,
    padding: 12,
    textAlign: "center",
  },
  heroPlaceholderTitle: { fontWeight: 1000 },
  heroPlaceholderText: { fontSize: 12, opacity: 0.85, lineHeight: 1.35 },

  heroBackBtn: {
    position: "absolute",
    top: 10,
    left: 10,
    border: "none",
    borderRadius: 999,
    padding: "10px 12px",
    fontWeight: 1000,
    background: "rgba(255,255,255,0.92)",
    boxShadow: "0 10px 22px rgba(0,0,0,0.18)",
    cursor: "pointer",
  },

  detailHeader: { padding: 12, borderBottom: "1px solid rgba(0,0,0,0.08)", flexShrink: 0 },
  detailTitleRow: { display: "flex", justifyContent: "space-between", gap: 10, alignItems: "flex-start" },
  detailTitle: { fontWeight: 1100, fontSize: 18, color: "#0f2b16" },
  detailBadge: { fontWeight: 1100, fontSize: 20, color: "#2e7d32", lineHeight: 1 },
  detailSub: { marginTop: 6, fontSize: 13, opacity: 0.85, color: "#0f2b16" },

  detailTabsRow: {
    display: "flex",
    gap: 8,
    padding: 12,
    paddingTop: 10,
    borderBottom: "1px solid rgba(0,0,0,0.08)",
    overflowX: "auto",
    flexShrink: 0,
  },
  detailTabBtn: {
    border: "1px solid rgba(0,0,0,0.12)",
    background: "white",
    padding: "8px 12px",
    borderRadius: 999,
    fontWeight: 1000,
    cursor: "pointer",
    color: "#0f2b16",
    whiteSpace: "nowrap",
  },
  detailTabBtnActive: { background: "#2e7d32", color: "white", border: "1px solid rgba(46,125,50,0.45)" },

  detailBody: {
    padding: 12,
    overflowY: "auto",
    WebkitOverflowScrolling: "touch",
    flex: 1,
    minHeight: 0,
  },

  sectionTitle: { fontWeight: 1100, fontSize: 14, color: "#0f2b16" },
  sectionTitleRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 10 },

  detailRow: {
    display: "grid",
    gridTemplateColumns: "92px 1fr",
    gap: 10,
    padding: "8px 0",
    borderBottom: "1px solid rgba(0,0,0,0.06)",
  },
  detailKey: { fontWeight: 1000, fontSize: 12, opacity: 0.7 },
  detailVal: { fontWeight: 700, fontSize: 13, color: "#0f2b16" },

  detailActionsRow: { display: "flex", gap: 10, marginTop: 12 },
  detailPrimaryBtn: {
    flex: 1,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "10px 12px",
    borderRadius: 999,
    textDecoration: "none",
    fontWeight: 1100,
    color: "white",
    background: "#2e7d32",
    border: "1px solid rgba(46,125,50,0.45)",
    boxShadow: "0 10px 22px rgba(0,0,0,0.18)",
  },
  detailBtn: {
    padding: "10px 12px",
    borderRadius: 999,
    background: "white",
    border: "1px solid rgba(0,0,0,0.12)",
    cursor: "pointer",
    fontWeight: 1100,
    color: "#0f2b16",
  },

  placeholderBox: {
    border: "1px solid rgba(46,125,50,0.18)",
    background: "rgba(46,125,50,0.07)",
    borderRadius: 14,
    padding: 12,
    color: "#0f2b16",
  },
  placeholderTitle: { fontWeight: 1100, marginBottom: 6 },
  placeholderText: { fontSize: 12, opacity: 0.85, lineHeight: 1.35 },

  imageLinkHint: { marginTop: 8, fontSize: 12, fontWeight: 900, color: "#2e7d32" },

  menuWrap: {
    width: "100%",
    overflowX: "auto",
    overflowY: "hidden",
    borderRadius: 14,
    border: "1px solid rgba(0,0,0,0.10)",
    background: "#0b1a10",
    cursor: "zoom-in",
  },
  menuImg: {
    width: "auto",
    maxWidth: "100%",
    height: "auto",
    display: "block",
    borderRadius: 0,
  },

  reviewsList: { display: "flex", flexDirection: "column", gap: 10 },
  reviewCard: {
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 14,
    padding: 12,
    background: "white",
    color: "#0f2b16",
  },
  reviewTop: {
    display: "flex",
    justifyContent: "space-between",
    gap: 10,
    marginBottom: 6,
    color: "#0f2b16",
  },
  reviewAuthor: {
    fontWeight: 1100,
    fontSize: 12,
    opacity: 0.85,
    color: "#0f2b16",
  },
  reviewRating: {
    fontWeight: 1100,
    fontSize: 12,
    color: "#2e7d32",
  },
  reviewText: {
    fontSize: 13,
    lineHeight: 1.35,
    color: "#0f2b16",
    opacity: 1,
  },

  addReviewBtn: {
    border: "1px solid rgba(46,125,50,0.30)",
    background: "rgba(46,125,50,0.10)",
    color: "#114d1f",
    fontWeight: 1000,
    padding: "8px 12px",
    borderRadius: 999,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  addReviewCard: {
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 14,
    padding: 12,
    background: "white",
    marginBottom: 12,
  },
  addReviewGrid: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 10 },
  addInput: {
    width: "100%",
    border: "1px solid rgba(0,0,0,0.12)",
    borderRadius: 12,
    padding: "10px 12px",
    outline: "none",
    fontSize: 13,
    color: "#0f2b16",
    background: "white",
  },
  addTextarea: {
    width: "100%",
    border: "1px solid rgba(0,0,0,0.12)",
    borderRadius: 12,
    padding: "10px 12px",
    outline: "none",
    fontSize: 13,
    resize: "vertical",
    color: "#0f2b16",
    background: "white",
  },
  addReviewActions: { display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 10 },
  addCancelBtn: {
    border: "1px solid rgba(0,0,0,0.12)",
    background: "white",
    padding: "10px 12px",
    borderRadius: 999,
    cursor: "pointer",
    fontWeight: 1000,
  },
  addSubmitBtn: {
    border: "1px solid rgba(46,125,50,0.45)",
    background: "#2e7d32",
    color: "white",
    padding: "10px 12px",
    borderRadius: 999,
    cursor: "pointer",
    fontWeight: 1100,
  },
  addReviewHint: { marginTop: 8, fontSize: 12, opacity: 0.7 },
  reviewMessage: {
    marginTop: 10,
    fontSize: 12,
    padding: "10px 10px",
    borderRadius: 12,
    background: "rgba(46,125,50,0.08)",
    border: "1px solid rgba(46,125,50,0.18)",
    color: "#114d1f",
    opacity: 1,
  },
  reviewMessageStandalone: {
    marginBottom: 12,
    fontSize: 12,
    padding: "10px 10px",
    borderRadius: 12,
    background: "rgba(46,125,50,0.08)",
    border: "1px solid rgba(46,125,50,0.18)",
    color: "#114d1f",
    opacity: 1,
  },

  addPhotoBtn: {
    border: "1px solid rgba(46,125,50,0.30)",
    background: "rgba(46,125,50,0.10)",
    color: "#114d1f",
    fontWeight: 1000,
    padding: "8px 12px",
    borderRadius: 999,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  galleryGrid: { display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 },
  galleryItemBtn: { border: "none", padding: 0, background: "transparent", cursor: "pointer" },
  galleryImg: {
    width: "100%",
    height: 96,
    objectFit: "cover",
    borderRadius: 14,
    border: "1px solid rgba(0,0,0,0.10)",
    background: "#0b1a10",
    display: "block",
  },

  viewerOverlay: {
    position: "absolute",
    inset: 0,
    zIndex: 9999,
    background: "rgba(0,0,0,0.92)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "column",
    gap: 12,
  },
  viewerClose: {
    position: "absolute",
    top: 12,
    right: 12,
    border: "none",
    borderRadius: 999,
    width: 44,
    height: 44,
    cursor: "pointer",
    fontWeight: 1000,
    fontSize: 18,
    background: "rgba(255,255,255,0.92)",
  },
  viewerControls: {
    position: "absolute",
    bottom: "calc(16px + env(safe-area-inset-bottom))",
    display: "flex",
    alignItems: "center",
    gap: 12,
    padding: "10px 12px",
    borderRadius: 999,
    background: "rgba(255,255,255,0.92)",
  },
  viewerBtn: {
    border: "1px solid rgba(0,0,0,0.12)",
    background: "white",
    borderRadius: 999,
    width: 44,
    height: 38,
    cursor: "pointer",
    fontWeight: 1100,
    fontSize: 18,
  },
};