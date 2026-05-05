import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MapContainer,
  TileLayer,
  Marker,
  Popup,
  ZoomControl,
  Circle,
} from "react-leaflet";
import MarkerClusterGroup from "react-leaflet-cluster";
import L from "leaflet";

import {
  collection,
  doc,
  getDocs,
  query as fsQuery,
  serverTimestamp,
  setDoc,
  where,
} from "firebase/firestore";
import { getDownloadURL, ref, uploadBytes } from "firebase/storage";
import { db, storage } from "./firebase";

import "leaflet/dist/leaflet.css";
import "leaflet.markercluster/dist/MarkerCluster.css";
import "leaflet.markercluster/dist/MarkerCluster.Default.css";

const HELLASVEG_WEBSITE = "https://www.hellasveg.gr";
const LS_PHOTOS_KEY = "veggieMap_userPhotos_v1";

/* -----------------------------
   Helpers
----------------------------- */

function toNumber(x) {
  const n = Number(String(x ?? "").trim());
  return Number.isFinite(n) ? n : null;
}

function cleanImportedUrl(raw) {
  return String(raw || "")
    .replace(/\uFEFF/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/^['"]+|['"]+$/g, "")
    .replace(/\r?\n|\r/g, "")
    .trim();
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
  const s = cleanImportedUrl(raw);
  if (!s) return "";
  if (/^(data:|blob:)/i.test(s)) return s;
  if (s.startsWith("//")) return `https:${s}`;

  if (/^https?:\/\//i.test(s)) {
    return dropboxToDirect(driveToDirect(s));
  }

  if (s.startsWith("www.")) {
    return dropboxToDirect(driveToDirect(`https://${s}`));
  }

  return dropboxToDirect(driveToDirect(`https://${s}`));
}

function normalizeUrl(raw) {
  const s = cleanImportedUrl(raw);
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("www.")) return `https://${s}`;
  return `https://${s}`;
}

function getPhotoRaw(data) {
  const candidates = [
    data.photoUrl,
    data.photoURL,
    data.photo,
    data.Photo,
    data["Photo"],
    data["Photo URL"],
    data["photo URL"],
    data["photo url"],
    data["Photo Url"],
    data["PHOTO URL"],
    data["Photo Link"],
    data["photo link"],
    data["Photo link"],
    data["PHOTO LINK"],
    data.photos,
    data.Photos,
    data.image,
    data.Image,
    data.imageUrl,
    data.imageURL,
    data["Image URL"],
    data["image url"],
    data["Image Url"],
    data["Cover Photo"],
    data["cover photo"],
    data["Cover photo"],
  ];

  for (const value of candidates) {
    if (!value) continue;

    if (typeof value === "string") return value;

    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && cleanImportedUrl(item)) return item;

        if (item && typeof item === "object") {
          const nested =
            item.url ||
            item.src ||
            item.link ||
            item.photoUrl ||
            item.photo ||
            item.downloadURL ||
            item.downloadUrl ||
            item.value ||
            "";

          if (typeof nested === "string" && cleanImportedUrl(nested)) {
            return nested;
          }
        }
      }
    }

    if (value && typeof value === "object") {
      const nested =
        value.url ||
        value.src ||
        value.link ||
        value.photoUrl ||
        value.photo ||
        value.downloadURL ||
        value.downloadUrl ||
        value.value ||
        "";

      if (typeof nested === "string" && cleanImportedUrl(nested)) {
        return nested;
      }
    }
  }

  return "";
}

function labelForCategory(category) {
  const cat = String(category || "").toLowerCase().trim();

  if (cat.includes("veggie")) return "VE";
  if (cat.includes("vegan")) return "VF";

  return "";
}

function normalizeDishType(value) {
  const s = String(value || "").trim().toLowerCase();
  if (s === "vegan") return "Vegan";
  return "Vegetarian";
}

function slugifyForId(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function makeReadableDocId(value, prefix = "") {
  const base = slugifyForId(value) || "item";
  const now = new Date();
  const pad = (x) => String(x).padStart(2, "0");

  return `${prefix}${base}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(
    now.getDate()
  )}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;

  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) ** 2;

  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function compressImageFile(file, maxWidth = 1400, quality = 0.72) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();

    reader.onload = () => {
      img.src = reader.result;
    };

    reader.onerror = reject;
    img.onerror = reject;

    img.onload = () => {
      const scale = Math.min(1, maxWidth / img.width);
      const width = Math.round(img.width * scale);
      const height = Math.round(img.height * scale);

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;

      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("Could not create canvas context"));
        return;
      }

      ctx.drawImage(img, 0, 0, width, height);

      canvas.toBlob(
        (blob) => {
          if (!blob) {
            reject(new Error("Image compression failed"));
            return;
          }

          resolve(blob);
        },
        "image/jpeg",
        quality
      );
    };

    reader.readAsDataURL(file);
  });
}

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

function uniqueDishNamesFromPlace(place) {
  const out = new Map();
  const reviews = Array.isArray(place?.reviews) ? place.reviews : [];

  for (const r of reviews) {
    const name = String(r?.dishName || "").trim();
    if (!name) continue;

    const key = name.toLowerCase();

    if (!out.has(key)) {
      out.set(key, {
        name,
        type: r?.dishType ? normalizeDishType(r.dishType) : "",
      });
    }
  }

  return Array.from(out.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function getNextAnonymousName(place) {
  const reviews = Array.isArray(place?.reviews) ? place.reviews : [];
  let highest = 0;

  for (const r of reviews) {
    const author = String(r?.author || "").trim().toLowerCase();
    const match = author.match(/^anonymous\s*(\d+)$/i);

    if (match && Number.isFinite(Number(match[1]))) {
      highest = Math.max(highest, Number(match[1]));
    }
  }

  return `Anonymous${highest + 1}`;
}

function createPinIcon(label) {
  const bg = label === "VE" ? "#f4c542" : "#2e7d32";

  return L.divIcon({
    className: "veggie-pin-marker",
    html: `
      <div style="position: relative; width: 22px; height: 32px;">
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
      <div style="position: relative; width: 22px; height: 22px;">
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
        width:42px;
        height:42px;
        border-radius:50%;
        display:flex;
        align-items:center;
        justify-content:center;
        color:white;
        font-weight:900;
        border:3px solid white;
        box-shadow:0 6px 16px rgba(0,0,0,0.25);
      ">${count}</div>
    `,
    className: "veggie-cluster",
    iconSize: L.point(42, 42),
  });
}

function useIsMobile(maxWidth = 900) {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined"
      ? window.matchMedia(`(max-width:${maxWidth}px)`).matches
      : false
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

function useDebouncedValue(value, delay = 300) {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(t);
  }, [value, delay]);

  return debounced;
}

function matchesPlace(place, q, searchMode) {
  if (!q) return true;

  const name = String(place.name || "").toLowerCase();
  const city = String(place.city || "").toLowerCase();
  const addr = String(place.location || "").toLowerCase();
  const reviews = Array.isArray(place.reviews) ? place.reviews : [];

  const reviewSearchText = reviews
    .map(
      (r) =>
        `${r.author || ""} ${r.text || ""} ${r.dishName || ""} ${r.dishType || ""} ${
          r.rating || ""
        }`
    )
    .join(" ")
    .toLowerCase();

  const dishNameSearchText = reviews
    .map((r) => `${r.dishName || ""}`)
    .join(" ")
    .toLowerCase();

  if (searchMode === "restaurant") return name.includes(q);
  if (searchMode === "region") return city.includes(q) || addr.includes(q);
  if (searchMode === "dishreview") return dishNameSearchText.includes(q);

  return (
    name.includes(q) ||
    city.includes(q) ||
    addr.includes(q) ||
    reviewSearchText.includes(q)
  );
}

/* -----------------------------
   Firestore Reads
----------------------------- */

async function fetchApprovedReviewsByPlace() {
  const q = fsQuery(collection(db, "reviews"), where("status", "==", "approved"));
  const snap = await getDocs(q);
  const byPlace = {};

  snap.forEach((docSnap) => {
    const data = docSnap.data() || {};
    const pid = String(data.placeId || "").trim();

    if (!pid) return;

    if (!byPlace[pid]) byPlace[pid] = [];

    byPlace[pid].push({
      id: docSnap.id,
      ...data,
      dishType: data.dishType ? normalizeDishType(data.dishType) : "",
      dishName: data.dishName || "",
      dishPhotoUrl: normalizeMediaUrl(data.dishPhotoUrl || ""),
    });
  });

  Object.keys(byPlace).forEach((pid) => {
    byPlace[pid].sort((a, b) => {
      const at = a.createdAt?.seconds ?? 0;
      const bt = b.createdAt?.seconds ?? 0;
      return bt - at;
    });
  });

  return byPlace;
}

async function fetchApprovedPhotosByPlace() {
  const q = fsQuery(collection(db, "photos"), where("status", "==", "approved"));
  const snap = await getDocs(q);
  const byPlace = {};

  snap.forEach((docSnap) => {
    const data = docSnap.data() || {};
    const pid = String(data.placeId || "").trim();
    const imageUrl = normalizeMediaUrl(data.imageUrl || data.photoUrl || data.url || "");

    if (!pid || !imageUrl) return;

    if (!byPlace[pid]) byPlace[pid] = [];

    byPlace[pid].push({
      id: docSnap.id,
      src: imageUrl,
      ts: data.createdAt?.seconds ? data.createdAt.seconds * 1000 : 0,
    });
  });

  Object.keys(byPlace).forEach((pid) => {
    byPlace[pid].sort((a, b) => (b.ts || 0) - (a.ts || 0));
  });

  return byPlace;
}

/* -----------------------------
   Memo Components
----------------------------- */

const ResultsList = memo(function ResultsList({ filteredResults, searchMode, onSelect }) {
  if (filteredResults.length === 0) {
    return <div style={styles.empty}>No matches.</div>;
  }

  return filteredResults.slice(0, 200).map((p) => (
    <button key={p.id} type="button" style={styles.resultItem} onClick={() => onSelect(p)}>
      <div style={styles.resultTop}>
        <div style={styles.resultName}>{p.name}</div>
        <div style={styles.resultBadge}>{p._label || ""}</div>
      </div>

      {p.location && <div style={styles.resultAddr}>{p.location}</div>}

      {searchMode === "dishreview" && Array.isArray(p.reviews) && p.reviews.length > 0 && (
        <div style={styles.resultReviewPreview}>
          {p.reviews[0]?.dishName || ""}
        </div>
      )}
    </button>
  ));
});

const MarkerLayer = memo(function MarkerLayer({
  places,
  iconsByLabel,
  selectedId,
  onSelect,
  markerRefs,
  clusterRef,
}) {
  return (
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
      {places.map((p) => (
        <Marker
          key={p.id}
          position={[p.lat, p.lng]}
          icon={iconsByLabel[p._label] ?? iconsByLabel[""]}
          eventHandlers={{ click: () => onSelect(p) }}
          ref={(refObj) => {
            if (refObj) markerRefs.current[p.id] = refObj;
          }}
        >
          <Popup>
            <div style={{ minWidth: 220 }}>
              <div style={{ fontWeight: 900, fontSize: 14 }}>{p.name}</div>

              {p.location && (
                <div style={{ marginTop: 8, fontSize: 12, opacity: 0.9 }}>{p.location}</div>
              )}

              {(!selectedId || selectedId !== p.id) && (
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
                    onClick={() => onSelect(p)}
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
  );
});

/* -----------------------------
   Main Component
----------------------------- */

export default function MapView() {
  const isMobile = useIsMobile(900);
  const ATTRIBUTION_GUTTER = 64;

  const [places, setPlaces] = useState([]);

  const [queryText, setQueryText] = useState("");
  const debouncedQueryText = useDebouncedValue(queryText, 300);

  const [searchMode, setSearchMode] = useState("all");
  const [searchOpen, setSearchOpen] = useState(false);

  const [activeCategories, setActiveCategories] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detailTab, setDetailTab] = useState("overview");

  const [nearMeOnly, setNearMeOnly] = useState(false);
  const [nearMeRadiusKm, setNearMeRadiusKm] = useState(10);

  const [photoFailed, setPhotoFailed] = useState(false);

  const [addingDishReview, setAddingDishReview] = useState(false);
  const [submittingDishReview, setSubmittingDishReview] = useState(false);
  const [newDishReview, setNewDishReview] = useState({
    name: "",
    dishName: "",
    rating: "5",
    dishType: "Vegetarian",
    text: "",
  });

  const [newDishReviewPhotoFile, setNewDishReviewPhotoFile] = useState(null);
  const [newDishReviewPhotoPreview, setNewDishReviewPhotoPreview] = useState("");

  const [reportOpen, setReportOpen] = useState(false);
  const [submittingReport, setSubmittingReport] = useState(false);
  const [reportMessage, setReportMessage] = useState("");
  const [reportTarget, setReportTarget] = useState({
    placeId: "",
    placeName: "",
  });
  const [reportForm, setReportForm] = useState({
    name: "",
    category: "location_changed",
    message: "",
  });

  const [localPhotosById, setLocalPhotosById] = useState(() =>
    typeof window !== "undefined" ? loadLocalPhotos() : {}
  );
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewerSrc, setViewerSrc] = useState("");
  const [viewerScale, setViewerScale] = useState(1);

  const [userLocation, setUserLocation] = useState(null);
  const [userLocationError, setUserLocationError] = useState("");
  const [locatingUser, setLocatingUser] = useState(false);
  const [watchingUserLocation, setWatchingUserLocation] = useState(false);

  const [sheetY, setSheetY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [maxSheetY, setMaxSheetY] = useState(520);

  const [flaggedReviewIds, setFlaggedReviewIds] = useState({});
  const [aboutOpen, setAboutOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);

  const mapRef = useRef(null);
  const markerRefs = useRef({});
  const clusterRef = useRef(null);
  const topUIRef = useRef(null);
  const detailCardRef = useRef(null);
  const hasCenteredOnUserRef = useRef(false);
  const watchIdRef = useRef(null);
  const fileInputRef = useRef(null);
  const dishReviewPhotoInputRef = useRef(null);
  const dragStartRef = useRef({ y: 0, startSheetY: 0 });

  const getMap = useCallback(() => {
    return mapRef.current?.leafletElement || mapRef.current;
  }, []);

  const getClusterGroup = useCallback(() => {
    return clusterRef.current?.leafletElement || clusterRef.current || null;
  }, []);

  const iconsByLabel = useMemo(() => {
    return {
      VE: createPinIcon("VE"),
      VF: createPinIcon("VF"),
      "": createPinIcon(""),
    };
  }, []);

  const userLocationIcon = useMemo(() => createUserLocationIcon(), []);

  const savedDishOptions = useMemo(() => uniqueDishNamesFromPlace(selected), [selected]);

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

  function clearDishReviewPhoto() {
    if (newDishReviewPhotoPreview) {
      URL.revokeObjectURL(newDishReviewPhotoPreview);
    }

    setNewDishReviewPhotoFile(null);
    setNewDishReviewPhotoPreview("");
  }

  function onDishReviewPhotoSelected(files) {
    const file = Array.from(files || []).find((f) => f.type.startsWith("image/"));

    if (!file) {
      alert("Please choose an image file.");
      return;
    }

    if (newDishReviewPhotoPreview) {
      URL.revokeObjectURL(newDishReviewPhotoPreview);
    }

    setNewDishReviewPhotoFile(file);
    setNewDishReviewPhotoPreview(URL.createObjectURL(file));
  }

  function openReportPlace(place) {
    setReportMessage("");
    setReportTarget({
      placeId: place.id,
      placeName: place.name,
    });
    setReportForm({
      name: "",
      category: "location_changed",
      message: "",
    });
    setReportOpen(true);
  }

  function closeReportIssue() {
    setReportOpen(false);
    setReportMessage("");
    setSubmittingReport(false);
  }

  function fitNearMeOnce(lat, lng, radiusKm = nearMeRadiusKm) {
    const map = getMap();
    if (!map) return;

    const radiusMeters = radiusKm * 1000;
    const latOffset = radiusMeters / 111320;
    const lngOffset = radiusMeters / (111320 * Math.cos((lat * Math.PI) / 180));

    const bounds = [
      [lat - latOffset, lng - lngOffset],
      [lat + latOffset, lng + lngOffset],
    ];

    setTimeout(() => {
      map.invalidateSize();
      map.fitBounds(bounds, {
        padding: [30, 30],
        maxZoom: 16,
        animate: true,
      });
    }, 100);
  }

  function addReviewToCurrentPlace(review) {
    setPlaces((prev) =>
      prev.map((place) => {
        if (place.id !== selected?.id) return place;

        return {
          ...place,
          reviews: [review, ...(Array.isArray(place.reviews) ? place.reviews : [])],
        };
      })
    );

    setSelected((prev) => {
      if (!prev) return prev;

      return {
        ...prev,
        reviews: [review, ...(Array.isArray(prev.reviews) ? prev.reviews : [])],
      };
    });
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

  useEffect(() => {
    return () => {
      if (
        typeof window !== "undefined" &&
        navigator.geolocation &&
        watchIdRef.current != null
      ) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!userLocation && nearMeOnly) {
      setNearMeOnly(false);
    }
  }, [userLocation, nearMeOnly]);

  useEffect(() => {
    if (!selected || reportOpen || aboutOpen || viewerOpen || legendOpen) return;

    const onPointerDownCapture = (e) => {
      const card = detailCardRef.current;
      if (!card) return;

      if (!card.contains(e.target)) {
        setSelected(null);
        setDetailTab("overview");
        setAddingDishReview(false);
      }
    };

    document.addEventListener("pointerdown", onPointerDownCapture, true);

    return () => {
      document.removeEventListener("pointerdown", onPointerDownCapture, true);
    };
  }, [selected, reportOpen, aboutOpen, viewerOpen, legendOpen]);

  useEffect(() => {
    async function loadData() {
      try {
        let reviewsByPlace = {};
        let approvedPhotosByPlace = {};

        try {
          reviewsByPlace = await fetchApprovedReviewsByPlace();
        } catch (err) {
          console.error("Firestore reviews failed to load:", err);
        }

        try {
          approvedPhotosByPlace = await fetchApprovedPhotosByPlace();
        } catch (err) {
          console.error("Firestore approved photos failed to load:", err);
        }

        const localPhotos = typeof window !== "undefined" ? loadLocalPhotos() : {};
        setLocalPhotosById(localPhotos);

        const snap = await getDocs(collection(db, "restaurants"));

        const cleaned = snap.docs
          .map((docSnap, i) => {
            const data = docSnap.data() || {};

            const id = String(docSnap.id || "").trim() || String(i);
            const number = String(data.number || "").trim();

            const legacyZeroBasedId =
              number && Number.isFinite(Number(number))
                ? String(Number(number) - 1)
                : "";

            const reviews =
              reviewsByPlace[id] ||
              reviewsByPlace[number] ||
              reviewsByPlace[legacyZeroBasedId] ||
              [];

            const approvedPhotos =
              approvedPhotosByPlace[id] ||
              approvedPhotosByPlace[number] ||
              approvedPhotosByPlace[legacyZeroBasedId] ||
              [];

            const lat = toNumber(data.lat);
            const lng = toNumber(data.lng);
            if (lat == null || lng == null) return null;

            const name = String(data.name || "").trim();
            const photoRaw = getPhotoRaw(data);

            return {
              id,
              number,
              name: name || "(Missing name)",
              location: String(data.location || "").trim(),
              category: String(data.category || "").trim(),
              city: String(data.city || "").trim(),
              url: normalizeUrl(data.url || ""),
              lat,
              lng,
              _label: labelForCategory(data.category),
              photoUrl: normalizeMediaUrl(photoRaw),
              _debugPhotoRaw: photoRaw,
              about: String(data.about || data.description || data.notes || "").trim(),
              phone: String(data.phone || data.telephone || "").trim(),
              price: String(data.price || data.priceRange || "").trim(),
              hours: String(data.hours || data.openingHours || data.openHours || "").trim(),
              percentVegan: String(
                data.percentVegan ||
                  data.veganPercent ||
                  data.veganPercentage ||
                  data["% vegan"] ||
                  ""
              ).trim(),
              reviews,
              approvedPhotos,
            };
          })
          .filter(Boolean)
          .sort((a, b) => {
            const an = Number(a.number);
            const bn = Number(b.number);

            if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
            if (Number.isFinite(an)) return -1;
            if (Number.isFinite(bn)) return 1;

            return String(a.name || "").localeCompare(String(b.name || ""));
          });

        setPlaces(cleaned);
      } catch (err) {
        console.error("Firestore load error:", err);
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

  function onSheetPointerDown(e) {
    setDragging(true);
    const clientY = e.touches?.[0]?.clientY ?? e.clientY ?? 0;
    dragStartRef.current = { y: clientY, startSheetY: sheetY };
  }

  function onSheetPointerMove(e) {
    if (!dragging) return;

    const clientY = e.touches?.[0]?.clientY ?? e.clientY ?? 0;
    const dy = clientY - dragStartRef.current.y;

    const next = Math.min(
      Math.max(dragStartRef.current.startSheetY + dy, 0),
      maxSheetY
    );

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

  function matchesWithAllFilters(place, q) {
    if (activeCategories.length > 0) {
      const cat = String(place.category || "").toLowerCase();

      const matchesAny = activeCategories.some((f) => {
        if (f === "veggie") return cat.includes("veggie");
        if (f === "vegan") return cat.includes("vegan");
        return false;
      });

      if (!matchesAny) return false;
    }

    if (nearMeOnly && userLocation) {
      const dist = haversineKm(userLocation.lat, userLocation.lng, place.lat, place.lng);
      if (dist > nearMeRadiusKm) return false;
    }

    return matchesPlace(place, q, searchMode);
  }

  const filteredResults = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    return places.filter((p) => matchesWithAllFilters(p, q));
  }, [
    places,
    queryText,
    searchMode,
    activeCategories,
    nearMeOnly,
    nearMeRadiusKm,
    userLocation,
  ]);

  const filteredMapPlaces = useMemo(() => {
    const q = debouncedQueryText.trim().toLowerCase();
    return places.filter((p) => matchesWithAllFilters(p, q));
  }, [
    places,
    debouncedQueryText,
    searchMode,
    activeCategories,
    nearMeOnly,
    nearMeRadiusKm,
    userLocation,
  ]);

  const combinedDishReviews = useMemo(() => {
    if (!selected) return [];

    return (selected.reviews || [])
      .map((r) => ({
        id: `review-${r.id || Math.random()}`,
        rawId: r.id || "",
        createdAtSec: r.createdAt?.seconds ?? 0,
        author: r.author || "",
        dishName: r.dishName || "",
        dishType: r.dishType ? normalizeDishType(r.dishType) : "",
        rating: r.rating,
        text: r.text || "",
        dishPhotoUrl: normalizeMediaUrl(r.dishPhotoUrl || ""),
      }))
      .sort((a, b) => b.createdAtSec - a.createdAtSec);
  }, [selected]);

  function computeStats(place) {
    const reviews = Array.isArray(place?.reviews) ? place.reviews : [];

    const rated = reviews.filter(
      (r) => typeof r?.rating === "number" && Number.isFinite(r.rating)
    );

    const displayCount = reviews.length;

    const displayRating =
      rated.length > 0 ? rated.reduce((sum, r) => sum + r.rating, 0) / rated.length : null;

    return { displayCount, displayRating };
  }

  function toggleCategory(val) {
    setActiveCategories((prev) => {
      const has = prev.includes(val);
      if (has) return prev.filter((x) => x !== val);
      return [...prev, val];
    });
  }

  const focusOn = useCallback(
    (p) => {
      const map = getMap();
      if (!map) return;

      try {
        map.invalidateSize();
      } catch {}

      const targetZoom = 17;

      requestAnimationFrame(() => {
        map.flyTo([p.lat, p.lng], targetZoom, {
          animate: true,
          duration: 0.6,
        });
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
    },
    [getClusterGroup, getMap]
  );

  const selectPlace = useCallback(
    (p) => {
      setSelected(p);
      setDetailTab("overview");
      setSearchOpen(false);
      setSheetY(0);
      setPhotoFailed(false);
      setAddingDishReview(false);
      setSubmittingDishReview(false);
      setNewDishReview({
        name: "",
        dishName: "",
        rating: "5",
        dishType: "Vegetarian",
        text: "",
      });
      clearDishReviewPhoto();
      focusOn(p);
    },
    [focusOn, newDishReviewPhotoPreview]
  );

  function closeSelectedPlace() {
    setSelected(null);
    setDetailTab("overview");
    setAddingDishReview(false);
    setSearchOpen(false);
    setSheetY(0);
    clearDishReviewPhoto();
  }

  const handleUseMyLocation = useCallback(() => {
    setUserLocationError("");

    if (nearMeOnly) {
      setNearMeOnly(false);
      return;
    }

    if (userLocation) {
      setNearMeOnly(true);
      fitNearMeOnce(userLocation.lat, userLocation.lng, nearMeRadiusKm);
      return;
    }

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
        setWatchingUserLocation(false);
        setNearMeOnly(true);
        setLocatingUser(false);

        fitNearMeOnce(lat, lng, nearMeRadiusKm);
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

        setWatchingUserLocation(false);
        setLocatingUser(false);
        hasCenteredOnUserRef.current = false;
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 5000,
      }
    );
  }, [nearMeOnly, userLocation, nearMeRadiusKm]);

  function clearUserLocation() {
    if (
      typeof window !== "undefined" &&
      navigator.geolocation &&
      watchIdRef.current != null
    ) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }

    hasCenteredOnUserRef.current = false;
    setWatchingUserLocation(false);
    setUserLocation(null);
    setUserLocationError("");
    setLocatingUser(false);
    setNearMeOnly(false);
  }

  async function flagReview(place, item) {
    const localKey = `${place.id}-${item.rawId || item.id || item.dishName || item.text || "review"}`;

    if (flaggedReviewIds[localKey]) return;

    setFlaggedReviewIds((prev) => ({
      ...prev,
      [localKey]: "sending",
    }));

    const issueObj = {
      author: "",
      text: "",
      status: "pending",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      source: "dish-review-flag",
      scope: "item",
      category: "flagged_review",
      placeId: place.id,
      placeName: place.name,
      itemId: item.rawId || item.id || "",
      itemLabel: item.dishName || item.text?.slice(0, 40) || "Review",
    };

    try {
      const reportDocId = makeReadableDocId(
        `${place.name}-${item.dishName || "review"}-flag`,
        "issue-"
      );

      await setDoc(doc(db, "issues_pending", reportDocId), issueObj);

      setFlaggedReviewIds((prev) => ({
        ...prev,
        [localKey]: "done",
      }));
    } catch (err) {
      console.error("Failed to flag review:", err);
      alert("Could not flag review. Check your Firebase rules.");

      setFlaggedReviewIds((prev) => {
        const next = { ...prev };
        delete next[localKey];
        return next;
      });
    }
  }

  async function submitReportIssue() {
    if (submittingReport) return;

    const author = String(reportForm.name || "").trim() || "";
    const category = String(reportForm.category || "other").trim();
    const message = String(reportForm.message || "").trim();

    const issueObj = {
      author,
      text: message,
      status: "pending",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      source: "place-report",
      scope: "place",
      category,
      placeId: reportTarget.placeId || "",
      placeName: reportTarget.placeName || "",
      itemId: "",
      itemLabel: "",
    };

    try {
      setSubmittingReport(true);
      setReportMessage("");

      const reportDocId = makeReadableDocId(
        `${reportTarget.placeName || "report"}-${category}`,
        "issue-"
      );

      await setDoc(doc(db, "issues_pending", reportDocId), issueObj);

      setReportOpen(false);
      setReportForm({
        name: "",
        category: "location_changed",
        message: "",
      });

      alert("Report sent.");
    } catch (err) {
      console.error("Failed to save issue report:", err);
      setReportMessage("Could not submit report.");
      alert("Could not submit report. Check your Firebase rules.");
    } finally {
      setSubmittingReport(false);
    }
  }

  async function submitDishReview() {
    if (!selected || submittingDishReview) return;

    const typedAuthor = String(newDishReview.name || "").trim();
    const author = typedAuthor || getNextAnonymousName(selected);
    const dishName = String(newDishReview.dishName || "").trim();
    const text = String(newDishReview.text || "").trim();
    const dishType = normalizeDishType(newDishReview.dishType);
    const ratingNum = Number(String(newDishReview.rating || "").trim());

    if (!dishName) {
      alert("Please enter a dish name.");
      return;
    }

    if (!Number.isFinite(ratingNum) || ratingNum < 0 || ratingNum > 5) {
      alert("Please choose a dish rating from 0 to 5.");
      return;
    }

    if (!text) {
      alert("Please write a review.");
      return;
    }

    const reviewDocId = makeReadableDocId(`${selected.name}-${dishName}`, "dish-review-");

    let dishPhotoUrl = "";
    let dishPhotoStoragePath = "";

    try {
      setSubmittingDishReview(true);

      if (newDishReviewPhotoFile) {
        const compressedBlob = await compressImageFile(newDishReviewPhotoFile, 1400, 0.72);
        dishPhotoStoragePath = `dish_review_photos/${selected.id}/${reviewDocId}.jpg`;
        const storageRef = ref(storage, dishPhotoStoragePath);

        await uploadBytes(storageRef, compressedBlob, {
          contentType: "image/jpeg",
        });

        dishPhotoUrl = await getDownloadURL(storageRef);
      }

      const reviewObj = {
        placeId: selected.id,
        placeName: selected.name,
        author,
        dishName,
        dishType,
        rating: ratingNum,
        text,
        dishPhotoUrl,
        dishPhotoStoragePath,
        status: "approved",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await setDoc(doc(db, "reviews", reviewDocId), reviewObj);

      const nowSeconds = Math.floor(Date.now() / 1000);
      const localReview = {
        id: reviewDocId,
        ...reviewObj,
        createdAt: { seconds: nowSeconds },
        updatedAt: { seconds: nowSeconds },
      };

      addReviewToCurrentPlace(localReview);

      setAddingDishReview(false);
      setNewDishReview({
        name: "",
        dishName: "",
        rating: "5",
        dishType: "Vegetarian",
        text: "",
      });
      clearDishReviewPhoto();

      alert("Review submitted.");
      setDetailTab("dishreview");
    } catch (err) {
      console.error("Failed to save dish review:", err);
      alert("Could not post review. Check your Firebase rules and try again.");
    } finally {
      setSubmittingDishReview(false);
    }
  }

  async function onUploadPhotos(files) {
    if (!selected || !files || files.length === 0 || uploadingPhoto) return;

    const file = Array.from(files).find((f) => f.type.startsWith("image/"));

    if (!file) {
      alert("Please choose an image file.");
      return;
    }

    try {
      setUploadingPhoto(true);

      const compressedBlob = await compressImageFile(file, 1400, 0.72);
      const photoId = makeReadableDocId(`${selected.name}-photo`, "photo-");
      const storagePath = `restaurant_photos/${selected.id}/${photoId}.jpg`;
      const storageRef = ref(storage, storagePath);

      await uploadBytes(storageRef, compressedBlob, {
        contentType: "image/jpeg",
      });

      const imageUrl = await getDownloadURL(storageRef);

      await setDoc(doc(db, "photos", photoId), {
        placeId: selected.id,
        placeName: selected.name,
        imageUrl,
        storagePath,
        status: "approved",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      setLocalPhotosById((prev) => {
        const next = { ...prev };
        const arr = Array.isArray(next[selected.id]) ? next[selected.id] : [];

        next[selected.id] = [
          {
            src: imageUrl,
            ts: Date.now(),
            pending: false,
          },
          ...arr,
        ].slice(0, 60);

        saveLocalPhotos(next);
        return next;
      });

      setSelected((prev) => {
        if (!prev) return prev;

        return {
          ...prev,
          approvedPhotos: [
            {
              id: photoId,
              src: imageUrl,
              ts: Date.now(),
            },
            ...(Array.isArray(prev.approvedPhotos) ? prev.approvedPhotos : []),
          ],
        };
      });

      setPlaces((prev) =>
        prev.map((place) => {
          if (place.id !== selected.id) return place;

          return {
            ...place,
            approvedPhotos: [
              {
                id: photoId,
                src: imageUrl,
                ts: Date.now(),
              },
              ...(Array.isArray(place.approvedPhotos) ? place.approvedPhotos : []),
            ],
          };
        })
      );

      alert("Photo submitted.");
    } catch (err) {
      console.error("Photo upload failed:", err);
      alert("Could not upload photo.");
    } finally {
      setUploadingPhoto(false);
    }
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
        <button type="button" onClick={() => setQueryText("")} style={styles.clearX}>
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
        style={{
          ...styles.locationBtn,
          ...(nearMeOnly ? styles.locationBtnActive : null),
        }}
        disabled={locatingUser}
      >
        {locatingUser ? "Starting..." : nearMeOnly ? "Near Me On" : "Use Location / Near Me"}
      </button>

      {userLocation && (
        <select
          value={nearMeRadiusKm}
          onChange={(e) => {
            const nextRadius = Number(e.target.value);
            setNearMeRadiusKm(nextRadius);

            if (nearMeOnly && userLocation) {
              fitNearMeOnce(userLocation.lat, userLocation.lng, nextRadius);
            }
          }}
          style={styles.radiusSelect}
        >
          <option value="1">1 km</option>
          <option value="3">3 km</option>
          <option value="5">5 km</option>
          <option value="10">10 km</option>
          <option value="25">25 km</option>
          <option value="50">50 km</option>
        </select>
      )}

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
    <div style={styles.locationSuccess}>{nearMeOnly ? "Near Me is on." : "Location found."}</div>
  ) : null;

  const FiltersAndResults = (
    <>
      <div style={styles.dropdownHeader}>
        <div>
          Results <span style={styles.count}>({filteredResults.length})</span>
        </div>

        <button type="button" onClick={() => setSearchOpen(false)} style={styles.closeDropBtn}>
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
            ["dishreview", "Dish Reviews"],
          ].map(([val, label]) => {
            const active = searchMode === val;

            return (
              <button
                key={val}
                type="button"
                onClick={() => setSearchMode(val)}
                style={{
                  ...styles.modeBtn,
                  ...(active ? styles.modeBtnActive : null),
                }}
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
                style={{
                  ...styles.chip,
                  ...(active ? styles.chipActive : null),
                }}
              >
                {label}
              </button>
            );
          })}

          {(activeCategories.length > 0 || nearMeOnly) && (
            <button
              type="button"
              onClick={() => {
                setActiveCategories([]);
                setNearMeOnly(false);
              }}
              style={styles.clearFiltersBtn}
            >
              Clear
            </button>
          )}
        </div>
      </div>

      <div style={styles.resultsList}>
        <ResultsList
          filteredResults={filteredResults}
          searchMode={searchMode}
          onSelect={selectPlace}
        />
      </div>
    </>
  );

  const mobileSheetStyle = useMemo(() => {
    return {
      ...styles.mobileSheet,
      transform: `translateY(${sheetY}px)`,
      transition: dragging ? "none" : "transform 220ms cubic-bezier(0.2, 0.9, 0.2, 1)",
      touchAction: "none",
    };
  }, [sheetY, dragging]);

  const DetailTabs = selected ? (
    <div style={styles.detailTabsRow}>
      {[
        ["overview", "Overview"],
        ["dishreview", "Dish Review"],
        ["photos", "Photos"],
      ].map(([key, label]) => {
        const active = detailTab === key;

        return (
          <button
            key={key}
            type="button"
            onClick={() => setDetailTab(key)}
            style={{
              ...styles.detailTabBtn,
              ...(active ? styles.detailTabBtnActive : null),
            }}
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
                <div style={styles.detailKey}>Dish Rating</div>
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

          {selected.about && (
            <div style={styles.detailRow}>
              <div style={styles.detailKey}>About</div>
              <div style={styles.detailVal}>{selected.about}</div>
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

            <button
              type="button"
              style={styles.reportInlineBtn}
              onClick={() => openReportPlace(selected)}
            >
              Report
            </button>

            <button type="button" style={styles.detailBtn} onClick={closeSelectedPlace}>
              Close
            </button>
          </div>

          <div style={styles.detailDisclaimer}>
            Information on this map may not be 100 percent accurate, so please confirm with the
            restaurant directly when possible.
          </div>
        </>
      )}

      {detailTab === "dishreview" && (
        <>
          <div style={styles.sectionTitleRow}>
            <div style={styles.sectionTitle}>Dish Review</div>

            <button
              type="button"
              style={styles.addReviewBtn}
              onClick={() => setAddingDishReview((v) => !v)}
            >
              + Add Dish Review
            </button>
          </div>

          {addingDishReview && (
            <div style={styles.addReviewCard}>
              {savedDishOptions.length > 0 && (
                <>
                  <div style={styles.savedDishLabel}>Saved dishes</div>

                  <div style={styles.savedDishWrap}>
                    {savedDishOptions.map((d) => (
                      <button
                        key={d.name.toLowerCase()}
                        type="button"
                        style={styles.savedDishChip}
                        onClick={() =>
                          setNewDishReview((p) => ({
                            ...p,
                            dishName: d.name,
                            dishType: d.type || p.dishType,
                          }))
                        }
                      >
                        {d.name}
                      </button>
                    ))}
                  </div>
                </>
              )}

              <div style={styles.addReviewGridResponsive}>
                <input
                  value={newDishReview.name}
                  onChange={(e) =>
                    setNewDishReview((p) => ({
                      ...p,
                      name: e.target.value,
                    }))
                  }
                  placeholder="Your name"
                  style={styles.addInput}
                />

                <input
                  value={newDishReview.dishName}
                  onChange={(e) =>
                    setNewDishReview((p) => ({
                      ...p,
                      dishName: e.target.value,
                    }))
                  }
                  placeholder="Dish name"
                  style={styles.addInput}
                />
              </div>

              <div style={styles.addReviewGridResponsive}>
                <select
                  value={newDishReview.rating}
                  onChange={(e) =>
                    setNewDishReview((p) => ({
                      ...p,
                      rating: e.target.value,
                    }))
                  }
                  style={styles.addInput}
                >
                  <option value="0">Dish rating: 0</option>
                  <option value="1">Dish rating: 1</option>
                  <option value="2">Dish rating: 2</option>
                  <option value="3">Dish rating: 3</option>
                  <option value="4">Dish rating: 4</option>
                  <option value="5">Dish rating: 5</option>
                </select>

                <select
                  value={newDishReview.dishType}
                  onChange={(e) =>
                    setNewDishReview((p) => ({
                      ...p,
                      dishType: e.target.value,
                    }))
                  }
                  style={styles.addInput}
                >
                  <option value="Vegetarian">Vegetarian</option>
                  <option value="Vegan">Vegan</option>
                </select>
              </div>

              <textarea
                value={newDishReview.text}
                onChange={(e) =>
                  setNewDishReview((p) => ({
                    ...p,
                    text: e.target.value,
                  }))
                }
                placeholder="Write your dish review…"
                rows={4}
                style={styles.addTextarea}
              />

              <div style={styles.dishPhotoUploadBox}>
                <input
                  ref={dishReviewPhotoInputRef}
                  type="file"
                  accept="image/*"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    onDishReviewPhotoSelected(e.target.files);
                    e.target.value = "";
                  }}
                />

                <div style={styles.dishPhotoUploadText}>
                  Food photo <span style={{ opacity: 0.65 }}>(optional, one photo only)</span>
                </div>

                {newDishReviewPhotoPreview ? (
                  <div style={styles.dishPhotoPreviewWrap}>
                    <img
                      src={newDishReviewPhotoPreview}
                      alt="Food preview"
                      style={styles.dishPhotoPreviewImg}
                    />

                    <button
                      type="button"
                      style={styles.removeDishPhotoBtn}
                      onClick={clearDishReviewPhoto}
                    >
                      Remove
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    style={styles.chooseDishPhotoBtn}
                    onClick={() => dishReviewPhotoInputRef.current?.click()}
                  >
                    + Add Food Photo
                  </button>
                )}
              </div>

              <div style={styles.addReviewActions}>
                <button
                  type="button"
                  style={styles.addCancelBtn}
                  onClick={() => {
                    setAddingDishReview(false);
                    clearDishReviewPhoto();
                  }}
                >
                  Cancel
                </button>

                <button
                  type="button"
                  style={styles.addSubmitBtn}
                  onClick={submitDishReview}
                  disabled={submittingDishReview}
                >
                  {submittingDishReview ? "Submitting..." : "Submit Review"}
                </button>
              </div>
            </div>
          )}

          {combinedDishReviews.length > 0 ? (
            <div style={styles.reviewsList}>
              {combinedDishReviews.slice(0, 50).map((item) => {
                const localKey = `${selected.id}-${
                  item.rawId || item.id || item.dishName || item.text || "review"
                }`;

                const flagState = flaggedReviewIds[localKey];

                return (
                  <div key={item.id} style={styles.reviewCard}>
                    <div style={styles.reviewHeaderRow}>
                      <div style={styles.reviewMain}>
                        {item.dishName ? <div style={styles.dishName}>{item.dishName}</div> : null}

                        <div style={styles.reviewMetaRow}>
                          {item.dishType ? (
                            <div style={styles.dishTypeBadge(item.dishType)}>
                              {item.dishType}
                            </div>
                          ) : null}

                          {item.author ? <div style={styles.reviewAuthor}>{item.author}</div> : null}
                        </div>
                      </div>

                      <div style={styles.reviewRatingBig}>
                        {item.rating != null && item.rating !== "" ? `${item.rating}★` : ""}
                      </div>
                    </div>

                    {item.text ? <div style={styles.reviewText}>{item.text}</div> : null}

                    {item.dishPhotoUrl ? (
                      <button
                        type="button"
                        style={styles.reviewPhotoBtn}
                        onClick={() => openViewer(item.dishPhotoUrl)}
                      >
                        <img
                          src={item.dishPhotoUrl}
                          alt={item.dishName || "Dish photo"}
                          style={styles.reviewPhotoImg}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                        />
                      </button>
                    ) : null}

                    <div style={styles.reviewActionsRow}>
                      {flagState === "done" ? (
                        <div style={styles.flaggedPill}>Flagged</div>
                      ) : (
                        <button
                          type="button"
                          style={{
                            ...styles.reportMiniBtn,
                            ...(flagState === "sending" ? styles.reportMiniBtnSending : null),
                          }}
                          onClick={() => flagReview(selected, item)}
                          disabled={flagState === "sending"}
                        >
                          {flagState === "sending" ? "Flagging..." : "Flag"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={styles.placeholderBox}>
              <div style={styles.placeholderTitle}>No dish reviews yet</div>
              <div style={styles.placeholderText}>Dish reviews will appear here.</div>
            </div>
          )}
        </>
      )}

      {detailTab === "photos" && (
        <>
          <div style={styles.sectionTitleRow}>
            <div style={styles.sectionTitle}>Photos</div>

            <button
              type="button"
              style={styles.addPhotoBtn}
              onClick={() => fileInputRef.current?.click()}
              disabled={uploadingPhoto}
            >
              {uploadingPhoto ? "Uploading..." : "+ Upload Photo"}
            </button>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              style={{ display: "none" }}
              onChange={(e) => {
                const files = e.target.files;
                onUploadPhotos(files);
                e.target.value = "";
              }}
            />
          </div>

          {(() => {
            const approvedArr = selected ? selected.approvedPhotos || [] : [];
            const approvedSrcSet = new Set(approvedArr.map((p) => String(p.src || "")));
            const localArr = selected ? localPhotosById[selected.id] || [] : [];
            const localPendingOnly = localArr.filter((p) => !approvedSrcSet.has(String(p.src || "")));
            const combined = [...approvedArr, ...localPendingOnly];

            if (combined.length === 0) {
              return (
                <div style={styles.placeholderBox}>
                  <div style={styles.placeholderTitle}>No photos yet</div>
                  <div style={styles.placeholderText}>Upload a photo to share it here.</div>
                </div>
              );
            }

            return (
              <div style={styles.galleryGrid}>
                {combined.slice(0, 60).map((ph, idx) => (
                  <button
                    key={ph.id || idx}
                    type="button"
                    style={styles.galleryItemBtn}
                    onClick={() => openViewer(ph.src)}
                  >
                    <div style={{ position: "relative" }}>
                      <img src={ph.src} alt="Photo" style={styles.galleryImg} loading="lazy" />
                    </div>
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
      ref={detailCardRef}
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
              No photo found or the link is not a direct image URL.
            </div>

            {selected._debugPhotoRaw ? (
              <div
                style={{
                  fontSize: 11,
                  opacity: 0.9,
                  marginTop: 8,
                  wordBreak: "break-all",
                }}
              >
                Raw photo value: {String(selected._debugPhotoRaw)}
              </div>
            ) : null}
          </div>
        )}

        {isMobile && (
          <button type="button" style={styles.heroCloseBtn} onClick={closeSelectedPlace}>
            Close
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
        @keyframes veggieFadeInUp {
          from { opacity: 0; transform: translateY(6px); }
          to { opacity: 1; transform: translateY(0); }
        }

        @keyframes veggiePulse {
          0% { transform: scale(1); }
          50% { transform: scale(0.97); }
          100% { transform: scale(1); }
        }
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

      {reportOpen && (
        <div style={styles.reportOverlay} onClick={closeReportIssue}>
          <div style={styles.reportModal} onClick={(e) => e.stopPropagation()}>
            <div style={styles.reportHeader}>
              <div style={styles.reportTitle}>Report</div>

              <button type="button" style={styles.reportCloseBtn} onClick={closeReportIssue}>
                ✕
              </button>
            </div>

            <div style={styles.reportTargetBox}>
              <div style={styles.reportTargetText}>
                <strong>{reportTarget.placeName}</strong>
              </div>
            </div>

            <div style={styles.googleFormField}>
              <label style={styles.googleFormLabel}>Name</label>

              <input
                value={reportForm.name}
                onChange={(e) => setReportForm((p) => ({ ...p, name: e.target.value }))}
                placeholder="Your answer"
                style={styles.googleFormInput}
              />
            </div>

            <div style={styles.googleFormField}>
              <label style={styles.googleFormLabel}>What changed?</label>

              <select
                value={reportForm.category}
                onChange={(e) => setReportForm((p) => ({ ...p, category: e.target.value }))}
                style={styles.googleFormInput}
              >
                <option value="location_changed">Location changed</option>
                <option value="closed">Closed</option>
                <option value="general_review">General review</option>
                <option value="other">Other</option>
              </select>
            </div>

            <div style={styles.googleFormField}>
              <label style={styles.googleFormLabel}>Details</label>

              <textarea
                value={reportForm.message}
                onChange={(e) => setReportForm((p) => ({ ...p, message: e.target.value }))}
                placeholder="Your answer"
                rows={5}
                style={styles.googleFormTextarea}
              />
            </div>

            {reportMessage ? <div style={styles.reviewMessage}>{reportMessage}</div> : null}

            <div style={styles.reportActions}>
              <button type="button" style={styles.addCancelBtn} onClick={closeReportIssue}>
                Cancel
              </button>

              <button
                type="button"
                style={styles.addSubmitBtn}
                onClick={submitReportIssue}
                disabled={submittingReport}
              >
                {submittingReport ? "Sending..." : "Send"}
              </button>
            </div>
          </div>
        </div>
      )}

      {legendOpen && (
        <div style={styles.reportOverlay} onClick={() => setLegendOpen(false)}>
          <div style={styles.aboutModal} onClick={(e) => e.stopPropagation()}>
            <div style={styles.reportHeader}>
              <div style={styles.reportTitle}>Map Key</div>

              <button
                type="button"
                style={styles.reportCloseBtn}
                onClick={() => setLegendOpen(false)}
              >
                ✕
              </button>
            </div>

            <div style={styles.legendText}>
              <div style={styles.legendItem}>
                <div style={{ ...styles.legendDot, background: "#f4c542" }} />

                <div>
                  <div style={styles.legendTitle}>Veggie Exclusive</div>
                  <div style={styles.legendDesc}>
                    This means the restaurant is fully vegetarian or fully vegan. It is not mainly a
                    meat-based restaurant.
                  </div>
                </div>
              </div>

              <div style={styles.legendItem}>
                <div style={{ ...styles.legendDot, background: "#2e7d32" }} />

                <div>
                  <div style={styles.legendTitle}>Vegan-Friendly</div>
                  <div style={styles.legendDesc}>
                    This means the restaurant is not fully vegetarian or vegan, but it has vegan or
                    vegetarian options available.
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {aboutOpen && (
        <div style={styles.reportOverlay} onClick={() => setAboutOpen(false)}>
          <div style={styles.aboutModal} onClick={(e) => e.stopPropagation()}>
            <div style={styles.reportHeader}>
              <div style={styles.reportTitle}>About HellasVeg</div>

              <button
                type="button"
                style={styles.reportCloseBtn}
                onClick={() => setAboutOpen(false)}
              >
                ✕
              </button>
            </div>

            <div style={styles.aboutText}>
              HellasVeg works to support and promote vegetarian and vegan living in Greece. This map
              is meant to help people find vegan and vegetarian food options more easily and share
              dish experiences with others.
              <br />
              <br />
              This map was developed in collaboration with students from Worcester Polytechnic
              Institute: Drew Ortlieb, Mason Affricano, Anjolina Ortiz, and Tyler Herland.
            </div>

            <a href={HELLASVEG_WEBSITE} target="_blank" rel="noreferrer" style={styles.aboutLink}>
              Visit HellasVeg Website →
            </a>
          </div>
        </div>
      )}

      {!isMobile && (
        <div ref={topUIRef} style={styles.topUI} onClick={(e) => e.stopPropagation()}>
          <div style={styles.topBarRow}>
            <div style={styles.searchRow}>{SearchBar}</div>

            {!searchOpen && (
              <>
                <button type="button" style={styles.keyBtn} onClick={() => setLegendOpen(true)}>
                  Map Key
                </button>

                <button type="button" style={styles.aboutBtn} onClick={() => setAboutOpen(true)}>
                  About HellasVeg
                </button>
              </>
            )}
          </div>

          {searchOpen && !selected && <div style={styles.dropdownPanel}>{FiltersAndResults}</div>}
        </div>
      )}

      {isMobile && !selected && (
        <div ref={topUIRef} style={styles.mobileOverlay} onClick={(e) => e.stopPropagation()}>
          {!searchOpen && (
            <div style={styles.mobileTopLeftWrap}>
              <button type="button" style={styles.mobileKeyBtn} onClick={() => setLegendOpen(true)}>
                Map Key
              </button>

              <button type="button" style={styles.mobileAboutBtn} onClick={() => setAboutOpen(true)}>
                About HellasVeg
              </button>
            </div>
          )}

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
          minZoom={3}
          maxZoom={18}
          zoomControl={false}
          preferCanvas={true}
          zoomSnap={0.5}
          zoomDelta={0.5}
          wheelPxPerZoomLevel={120}
          bounceAtZoomLimits={false}
          style={{ height: "100%", width: "100%" }}
        >
          <ZoomControl position="topright" />

          <TileLayer
            attribution="Tiles © Esri"
            url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
            maxNativeZoom={18}
            maxZoom={18}
          />

          <TileLayer
            attribution="Labels © Esri"
            url="https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"
            pane="overlayPane"
            maxNativeZoom={18}
            maxZoom={18}
          />

          {userLocation && (
            <>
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

              {nearMeOnly && (
                <Circle
                  center={[userLocation.lat, userLocation.lng]}
                  radius={nearMeRadiusKm * 1000}
                  interactive={false}
                  pathOptions={{
                    color: "#2563eb",
                    fillColor: "#2563eb",
                    fillOpacity: 0.08,
                    weight: 1.5,
                  }}
                />
              )}
            </>
          )}

          <MarkerLayer
            places={filteredMapPlaces}
            iconsByLabel={iconsByLabel}
            selectedId={selected?.id || null}
            onSelect={selectPlace}
            markerRefs={markerRefs}
            clusterRef={clusterRef}
          />
        </MapContainer>
      </div>
    </div>
  );
}

const styles = {
  page: {
    height: "100dvh",
    width: "100vw",
    position: "relative",
    overflow: "hidden",
    background: "#f6faf6",
  },
  mapWrap: {
    position: "absolute",
    inset: 0,
  },
  topUI: {
    position: "absolute",
    zIndex: 2000,
    top: 12,
    left: 12,
    right: 12,
    width: "min(720px, calc(100vw - 24px))",
  },
  topBarRow: {
    display: "flex",
    gap: 10,
    alignItems: "center",
  },
  searchRow: {
    display: "flex",
    gap: 10,
    alignItems: "center",
    flex: 1,
  },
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
    minWidth: 0,
  },
  searchIcon: {
    fontSize: 16,
    opacity: 0.75,
  },
  searchInput: {
    flex: 1,
    border: "none",
    outline: "none",
    fontSize: 15,
    background: "transparent",
    color: "#0f2b16",
    minWidth: 0,
  },
  clearX: {
    width: 28,
    height: 28,
    borderRadius: 999,
    border: "none",
    background: "rgba(0,0,0,0.06)",
    cursor: "pointer",
    fontSize: 18,
    color: "rgba(0,0,0,0.55)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    lineHeight: 1,
    flexShrink: 0,
  },
  aboutBtn: {
    border: "1px solid rgba(46,125,50,0.20)",
    background: "rgba(255,255,255,0.95)",
    color: "#114d1f",
    borderRadius: 16,
    padding: "11px 14px",
    fontWeight: 1000,
    cursor: "pointer",
    boxShadow: "0 10px 26px rgba(0,0,0,0.18)",
    backdropFilter: "blur(10px)",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  keyBtn: {
    border: "1px solid rgba(46,125,50,0.20)",
    background: "rgba(255,255,255,0.95)",
    color: "#114d1f",
    borderRadius: 16,
    padding: "11px 14px",
    fontWeight: 1000,
    cursor: "pointer",
    boxShadow: "0 10px 26px rgba(0,0,0,0.18)",
    backdropFilter: "blur(10px)",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  mobileTopLeftWrap: {
    position: "absolute",
    top: 12,
    left: 12,
    right: 12,
    pointerEvents: "auto",
    maxWidth: "calc(100vw - 24px)",
    display: "flex",
    gap: 8,
    alignItems: "center",
    flexWrap: "wrap",
  },
  mobileAboutBtn: {
    border: "1px solid rgba(46,125,50,0.20)",
    background: "rgba(255,255,255,0.96)",
    color: "#114d1f",
    borderRadius: 999,
    padding: "10px 14px",
    fontWeight: 1000,
    cursor: "pointer",
    boxShadow: "0 12px 28px rgba(0,0,0,0.18)",
    fontSize: 12,
    maxWidth: "100%",
    whiteSpace: "nowrap",
  },
  mobileKeyBtn: {
    border: "1px solid rgba(46,125,50,0.20)",
    background: "rgba(255,255,255,0.96)",
    color: "#114d1f",
    borderRadius: 999,
    padding: "10px 14px",
    fontWeight: 1000,
    cursor: "pointer",
    boxShadow: "0 12px 28px rgba(0,0,0,0.18)",
    fontSize: 12,
    maxWidth: "100%",
    whiteSpace: "nowrap",
  },
  dropdownPanel: {
    marginTop: 10,
    background: "rgba(255,255,255,0.97)",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 16,
    boxShadow: "0 14px 34px rgba(0,0,0,0.22)",
    overflow: "hidden",
    backdropFilter: "blur(10px)",
    display: "flex",
    flexDirection: "column",
    maxHeight: "calc(100dvh - 110px)",
    minHeight: 0,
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
    flexShrink: 0,
    gap: 10,
  },
  closeDropBtn: {
    border: "none",
    background: "rgba(0,0,0,0.06)",
    width: 40,
    height: 40,
    minWidth: 40,
    borderRadius: 999,
    cursor: "pointer",
    fontWeight: 1000,
    color: "rgba(0,0,0,0.55)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    lineHeight: 1,
    fontSize: 20,
    flexShrink: 0,
  },
  count: {
    opacity: 0.7,
    fontWeight: 900,
  },
  filterInner: {
    padding: 12,
    borderBottom: "1px solid rgba(0,0,0,0.08)",
    flexShrink: 0,
  },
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
  locationBtnActive: {
    background: "#2563eb",
    color: "white",
    border: "1px solid rgba(37,99,235,0.45)",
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
  nearMeRow: {
    display: "flex",
    gap: 8,
    flexWrap: "wrap",
    alignItems: "center",
    marginBottom: 4,
  },
  radiusSelect: {
    border: "1px solid rgba(0,0,0,0.12)",
    background: "white",
    borderRadius: 999,
    padding: "8px 12px",
    fontWeight: 900,
    fontSize: 12,
    color: "#0f2b16",
    outline: "none",
  },
  modeRow: {
    display: "flex",
    gap: 8,
    flexWrap: "wrap",
  },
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
  chipsRow: {
    display: "flex",
    gap: 8,
    flexWrap: "wrap",
    alignItems: "center",
  },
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
    minHeight: 0,
    overflowY: "auto",
    overflowX: "hidden",
    padding: 12,
    paddingTop: 14,
    paddingBottom: 18,
    display: "flex",
    flexDirection: "column",
    gap: 12,
    WebkitOverflowScrolling: "touch",
    overscrollBehavior: "contain",
    boxSizing: "border-box",
  },
  resultItem: {
    textAlign: "left",
    background: "white",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 18,
    padding: 14,
    cursor: "pointer",
    color: "#0f2b16",
    width: "100%",
    overflow: "hidden",
    boxSizing: "border-box",
    minHeight: 64,
  },
  resultTop: {
    display: "flex",
    justifyContent: "space-between",
    gap: 10,
    alignItems: "flex-start",
    marginBottom: 6,
  },
  resultName: {
    fontWeight: 1000,
    fontSize: 14,
    minWidth: 0,
    overflowWrap: "anywhere",
  },
  resultBadge: {
    minWidth: 44,
    textAlign: "right",
    fontWeight: 1000,
    fontSize: 18,
    color: "#2e7d32",
    letterSpacing: 0.5,
    lineHeight: 1,
    flexShrink: 0,
  },
  resultAddr: {
    fontSize: 12.5,
    opacity: 0.9,
    overflowWrap: "anywhere",
  },
  resultReviewPreview: {
    marginTop: 8,
    fontSize: 12,
    lineHeight: 1.35,
    opacity: 0.82,
    display: "-webkit-box",
    WebkitLineClamp: 2,
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
    overflowWrap: "anywhere",
  },
  empty: {
    padding: 12,
    fontSize: 13,
    opacity: 0.75,
  },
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
    overflow: "hidden",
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
    flexShrink: 0,
  },
  sheetHandle: {
    width: 54,
    height: 6,
    borderRadius: 999,
    background: "rgba(0,0,0,0.18)",
  },
  mobileSheetInner: {
    flex: 1,
    minHeight: 0,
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
    maxHeight: "calc(100dvh - 24px)",
    background: "rgba(255,255,255,0.98)",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 18,
    boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
    overflow: "hidden",
    backdropFilter: "blur(10px)",
    display: "flex",
    flexDirection: "column",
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
  heroWrap: {
    position: "relative",
    width: "100%",
    height: 190,
    background: "#0b1a10",
    flexShrink: 0,
  },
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
  heroPlaceholderTitle: {
    fontWeight: 1000,
  },
  heroPlaceholderText: {
    fontSize: 12,
    opacity: 0.85,
    lineHeight: 1.35,
  },
  heroCloseBtn: {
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
  detailHeader: {
    padding: 12,
    borderBottom: "1px solid rgba(0,0,0,0.08)",
    flexShrink: 0,
  },
  detailTitleRow: {
    display: "flex",
    justifyContent: "space-between",
    gap: 10,
    alignItems: "flex-start",
  },
  detailTitle: {
    fontWeight: 1100,
    fontSize: 18,
    color: "#0f2b16",
    minWidth: 0,
    overflowWrap: "anywhere",
  },
  detailBadge: {
    fontWeight: 1100,
    fontSize: 20,
    color: "#2e7d32",
    lineHeight: 1,
    flexShrink: 0,
  },
  detailSub: {
    marginTop: 6,
    fontSize: 13,
    opacity: 0.85,
    color: "#0f2b16",
    overflowWrap: "anywhere",
  },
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
    flexShrink: 0,
  },
  detailTabBtnActive: {
    background: "#2e7d32",
    color: "white",
    border: "1px solid rgba(46,125,50,0.45)",
  },
  detailBody: {
    padding: 12,
    paddingBottom: 90,
    overflowY: "auto",
    WebkitOverflowScrolling: "touch",
    flex: 1,
    minHeight: 0,
  },
  sectionTitle: {
    fontWeight: 1100,
    fontSize: 14,
    color: "#0f2b16",
  },
  sectionTitleRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    marginBottom: 10,
    flexWrap: "wrap",
  },
  detailRow: {
    display: "grid",
    gridTemplateColumns: "minmax(72px, 92px) minmax(0, 1fr)",
    gap: 10,
    padding: "8px 0",
    borderBottom: "1px solid rgba(0,0,0,0.06)",
  },
  detailKey: {
    fontWeight: 1000,
    fontSize: 12,
    opacity: 0.7,
  },
  detailVal: {
    fontWeight: 700,
    fontSize: 13,
    color: "#0f2b16",
    minWidth: 0,
    overflowWrap: "anywhere",
  },
  detailActionsRow: {
    display: "flex",
    gap: 10,
    marginTop: 12,
    flexWrap: "wrap",
  },
  detailPrimaryBtn: {
    flex: 1,
    minWidth: 140,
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
  reportInlineBtn: {
    padding: "8px 10px",
    borderRadius: 999,
    background: "rgba(220,38,38,0.08)",
    border: "1px solid rgba(220,38,38,0.16)",
    cursor: "pointer",
    fontWeight: 900,
    color: "#991b1b",
    fontSize: 12,
  },
  detailDisclaimer: {
    marginTop: 14,
    fontSize: 11,
    lineHeight: 1.45,
    color: "rgba(15,43,22,0.72)",
  },
  placeholderBox: {
    border: "1px solid rgba(46,125,50,0.18)",
    background: "rgba(46,125,50,0.07)",
    borderRadius: 14,
    padding: 12,
    color: "#0f2b16",
  },
  placeholderTitle: {
    fontWeight: 1100,
    marginBottom: 6,
  },
  placeholderText: {
    fontSize: 12,
    opacity: 0.85,
    lineHeight: 1.35,
  },
  reviewsList: {
    display: "flex",
    flexDirection: "column",
    gap: 10,
  },
  reviewCard: {
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 18,
    padding: 12,
    background: "white",
    color: "#0f2b16",
    overflow: "hidden",
    boxShadow: "0 2px 10px rgba(0,0,0,0.03)",
    animation: "veggieFadeInUp 180ms ease-out",
  },
  reviewHeaderRow: {
    display: "flex",
    justifyContent: "space-between",
    gap: 10,
    alignItems: "flex-start",
    marginBottom: 8,
  },
  reviewMain: {
    minWidth: 0,
    flex: 1,
  },
  reviewAuthor: {
    fontWeight: 800,
    fontSize: 11,
    opacity: 0.75,
    color: "#0f2b16",
    overflowWrap: "anywhere",
  },
  reviewRatingBig: {
    fontWeight: 1100,
    fontSize: 18,
    color: "#2e7d32",
    whiteSpace: "nowrap",
    flexShrink: 0,
    lineHeight: 1,
    paddingTop: 2,
  },
  dishName: {
    fontSize: 15,
    fontWeight: 1100,
    color: "#0f2b16",
    marginBottom: 8,
    overflowWrap: "anywhere",
    lineHeight: 1.25,
  },
  reviewMetaRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
    marginBottom: 0,
  },
  reviewText: {
    fontSize: 14,
    lineHeight: 1.45,
    color: "#0f2b16",
    opacity: 1,
    overflowWrap: "anywhere",
    marginBottom: 10,
  },
  dishTypeBadge: (type) => ({
    border: "1px solid rgba(46,125,50,0.24)",
    background: type === "Vegan" ? "rgba(46,125,50,0.12)" : "rgba(244,197,66,0.20)",
    color: "#114d1f",
    fontWeight: 1000,
    padding: "5px 10px",
    borderRadius: 999,
    fontSize: 11,
    whiteSpace: "nowrap",
    display: "inline-flex",
    alignItems: "center",
    lineHeight: 1.1,
  }),
  reviewActionsRow: {
    display: "flex",
    justifyContent: "flex-end",
    marginTop: 4,
  },
  reportMiniBtn: {
    border: "1px solid rgba(220,38,38,0.16)",
    background: "rgba(220,38,38,0.08)",
    color: "#991b1b",
    fontWeight: 1000,
    padding: "6px 10px",
    borderRadius: 999,
    cursor: "pointer",
    fontSize: 11,
    minWidth: 66,
    transition: "all 140ms ease",
  },
  reportMiniBtnSending: {
    opacity: 0.75,
    cursor: "default",
    animation: "veggiePulse 500ms ease-in-out infinite",
  },
  flaggedPill: {
    border: "1px solid rgba(46,125,50,0.18)",
    background: "rgba(46,125,50,0.10)",
    color: "#114d1f",
    fontWeight: 1000,
    padding: "6px 10px",
    borderRadius: 999,
    fontSize: 11,
    animation: "veggieFadeInUp 180ms ease-out",
  },
  savedDishLabel: {
    fontSize: 12,
    fontWeight: 1000,
    color: "#0f2b16",
    marginBottom: 8,
  },
  savedDishWrap: {
    display: "flex",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: 12,
  },
  savedDishChip: {
    border: "1px solid rgba(46,125,50,0.25)",
    background: "rgba(46,125,50,0.08)",
    color: "#114d1f",
    padding: "8px 10px",
    borderRadius: 999,
    fontWeight: 900,
    fontSize: 12,
    cursor: "pointer",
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
    overflow: "visible",
  },
  addReviewGridResponsive: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
    gap: 10,
    marginBottom: 10,
  },
  addInput: {
    width: "100%",
    maxWidth: "100%",
    border: "1px solid rgba(0,0,0,0.12)",
    borderRadius: 12,
    padding: "10px 12px",
    outline: "none",
    fontSize: 13,
    color: "#0f2b16",
    background: "white",
    minWidth: 0,
    boxSizing: "border-box",
  },
  addTextarea: {
    width: "100%",
    maxWidth: "100%",
    border: "1px solid rgba(0,0,0,0.12)",
    borderRadius: 12,
    padding: "10px 12px",
    outline: "none",
    fontSize: 13,
    resize: "vertical",
    color: "#0f2b16",
    background: "white",
    minWidth: 0,
    boxSizing: "border-box",
  },
  addReviewActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: 10,
    marginTop: 10,
    flexWrap: "wrap",
  },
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
  reviewMessage: {
    marginTop: 10,
    fontSize: 12,
    padding: "10px 10px",
    borderRadius: 12,
    background: "rgba(46,125,50,0.08)",
    border: "1px solid rgba(46,125,50,0.18)",
    color: "#114d1f",
    opacity: 1,
    overflowWrap: "anywhere",
  },
  dishPhotoUploadBox: {
    border: "1px solid rgba(0,0,0,0.10)",
    background: "rgba(46,125,50,0.04)",
    borderRadius: 14,
    padding: 12,
    marginTop: 10,
    marginBottom: 10,
  },
  dishPhotoUploadText: {
    fontSize: 12,
    fontWeight: 1000,
    color: "#0f2b16",
    marginBottom: 10,
  },
  chooseDishPhotoBtn: {
    border: "1px solid rgba(46,125,50,0.30)",
    background: "rgba(46,125,50,0.10)",
    color: "#114d1f",
    fontWeight: 1000,
    padding: "9px 12px",
    borderRadius: 999,
    cursor: "pointer",
  },
  dishPhotoPreviewWrap: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    flexWrap: "wrap",
  },
  dishPhotoPreviewImg: {
    width: 92,
    height: 92,
    objectFit: "cover",
    borderRadius: 14,
    border: "1px solid rgba(0,0,0,0.10)",
    background: "#0b1a10",
  },
  removeDishPhotoBtn: {
    border: "1px solid rgba(220,38,38,0.16)",
    background: "rgba(220,38,38,0.08)",
    color: "#991b1b",
    fontWeight: 1000,
    padding: "8px 10px",
    borderRadius: 999,
    cursor: "pointer",
  },
  reviewPhotoBtn: {
    border: "none",
    background: "transparent",
    padding: 0,
    marginTop: 4,
    marginBottom: 10,
    cursor: "zoom-in",
    width: "100%",
    textAlign: "left",
  },
  reviewPhotoImg: {
    width: "100%",
    maxHeight: 180,
    objectFit: "cover",
    borderRadius: 14,
    border: "1px solid rgba(0,0,0,0.10)",
    background: "#0b1a10",
    display: "block",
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
  galleryGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(3, 1fr)",
    gap: 10,
  },
  galleryItemBtn: {
    border: "none",
    padding: 0,
    background: "transparent",
    cursor: "pointer",
  },
  galleryImg: {
    width: "100%",
    height: 96,
    objectFit: "cover",
    borderRadius: 14,
    border: "1px solid rgba(0,0,0,0.10)",
    background: "#0b1a10",
    display: "block",
  },
  pendingPhotoPill: {
    position: "absolute",
    right: 8,
    bottom: 8,
    background: "rgba(0,0,0,0.72)",
    color: "white",
    borderRadius: 999,
    padding: "4px 8px",
    fontSize: 11,
    fontWeight: 900,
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
    fontSize: 20,
    background: "rgba(255,255,255,0.92)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    lineHeight: 1,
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
  reportOverlay: {
    position: "absolute",
    inset: 0,
    zIndex: 4000,
    background: "rgba(0,0,0,0.45)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 16,
  },
  reportModal: {
    width: "min(560px, 100%)",
    background: "rgba(255,255,255,0.99)",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 18,
    boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
    padding: 16,
    maxHeight: "90vh",
    overflowY: "auto",
  },
  aboutModal: {
    width: "min(520px, 100%)",
    background: "rgba(255,255,255,0.99)",
    border: "1px solid rgba(0,0,0,0.10)",
    borderRadius: 18,
    boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
    padding: 16,
    maxHeight: "90vh",
    overflowY: "auto",
  },
  aboutText: {
    fontSize: 14,
    lineHeight: 1.55,
    color: "#0f2b16",
    marginBottom: 14,
  },
  aboutLink: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "10px 14px",
    borderRadius: 999,
    textDecoration: "none",
    fontWeight: 1000,
    color: "white",
    background: "#2e7d32",
    border: "1px solid rgba(46,125,50,0.45)",
  },
  reportHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    marginBottom: 14,
  },
  reportTitle: {
    fontSize: 18,
    fontWeight: 1100,
    color: "#0f2b16",
  },
  reportCloseBtn: {
    border: "none",
    background: "rgba(0,0,0,0.06)",
    width: 40,
    height: 40,
    minWidth: 40,
    borderRadius: 999,
    cursor: "pointer",
    fontWeight: 1000,
    fontSize: 20,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    lineHeight: 1,
  },
  reportTargetBox: {
    marginBottom: 14,
    padding: "10px 12px",
    borderRadius: 12,
    background: "rgba(0,0,0,0.04)",
    border: "1px solid rgba(0,0,0,0.08)",
  },
  reportTargetText: {
    fontSize: 12,
    color: "#0f2b16",
    overflowWrap: "anywhere",
  },
  googleFormField: {
    marginBottom: 16,
  },
  googleFormLabel: {
    display: "block",
    fontSize: 13,
    fontWeight: 900,
    color: "#0f2b16",
    marginBottom: 8,
  },
  googleFormInput: {
    width: "100%",
    border: "none",
    borderBottom: "2px solid rgba(0,0,0,0.12)",
    padding: "10px 2px",
    fontSize: 14,
    outline: "none",
    background: "transparent",
    color: "#0f2b16",
    boxSizing: "border-box",
  },
  googleFormTextarea: {
    width: "100%",
    border: "none",
    borderBottom: "2px solid rgba(0,0,0,0.12)",
    padding: "10px 2px",
    fontSize: 14,
    outline: "none",
    resize: "vertical",
    background: "transparent",
    color: "#0f2b16",
    boxSizing: "border-box",
  },
  reportActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: 10,
    marginTop: 12,
    flexWrap: "wrap",
  },
  legendText: {
    display: "flex",
    flexDirection: "column",
    gap: 14,
    color: "#0f2b16",
  },
  legendItem: {
    display: "grid",
    gridTemplateColumns: "28px minmax(0, 1fr)",
    gap: 12,
    alignItems: "flex-start",
    padding: "12px 0",
    borderBottom: "1px solid rgba(0,0,0,0.08)",
  },
  legendDot: {
    width: 22,
    height: 22,
    borderRadius: "50% 50% 50% 0",
    transform: "rotate(-45deg)",
    border: "2px solid white",
    boxShadow: "0 3px 8px rgba(0,0,0,0.22)",
    marginTop: 2,
  },
  legendTitle: {
    fontWeight: 1100,
    fontSize: 14,
    marginBottom: 4,
  },
  legendDesc: {
    fontSize: 13,
    lineHeight: 1.45,
    opacity: 0.82,
  },
};