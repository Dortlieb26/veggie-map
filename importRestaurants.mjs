import fs from "fs";
import Papa from "papaparse";
import { initializeApp } from "firebase/app";
import { getFirestore, collection, doc, setDoc, getDocs } from "firebase/firestore";

const firebaseConfig = {
  apiKey: "AIzaSyCD4jIRvE90OA9IS6GDEdH6cn478HEs9kM",
  authDomain: "veggiemap-30045.firebaseapp.com",
  projectId: "veggiemap-30045",
  storageBucket: "veggiemap-30045.firebasestorage.app",
  messagingSenderId: "215710263618",
  appId: "1:215710263618:web:b79e0d6c0b9123c00780db",
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

const CSV_PATH = "./public/Veggie Map Data.csv";

function cleanKey(key) {
  return String(key || "")
    .replace(/\uFEFF/g, "")
    .trim()
    .toLowerCase();
}

function cleanValue(value) {
  return String(value ?? "").trim();
}

function parseNumber(value) {
  const n = Number(String(value ?? "").trim());
  return Number.isFinite(n) ? n : null;
}

async function importRestaurants() {
  const csvFile = fs.readFileSync(CSV_PATH, "utf8");

  const parsed = Papa.parse(csvFile, {
    header: true,
    skipEmptyLines: true,
  });

  console.log("HEADERS:", parsed.meta.fields);
  console.log("FIRST ROW:", parsed.data[0]);
  console.log("TOTAL ROWS:", parsed.data.length);

  const existingSnap = await getDocs(collection(db, "restaurants"));
  console.log(`Current docs already in restaurants: ${existingSnap.size}`);

  let importedCount = 0;
  let skippedCount = 0;

  for (const rawRow of parsed.data) {
    const row = {};

    for (const key of Object.keys(rawRow)) {
      row[cleanKey(key)] = rawRow[key];
    }

    const name =
      cleanValue(row["restaurants name"]) ||
      cleanValue(row["restaurant"]) ||
      cleanValue(row["name"]);

    const number = cleanValue(row["number"]);

    if (!name || !number) {
      skippedCount++;
      continue;
    }

    const location = cleanValue(row["location"]);
    const category = cleanValue(row["category"]);
    const city = cleanValue(row["city"]);
    const url = cleanValue(row["url"]);
    const photoUrl = cleanValue(row["photo url"]);
    const lat = parseNumber(row["latitude"]);
    const lng = parseNumber(row["longitude"]);

    if (lat === null || lng === null) {
      console.log(`Skipping ${name} because lat/lng are invalid`);
      skippedCount++;
      continue;
    }

    const docId = number.padStart(3, "0");

    await setDoc(doc(db, "restaurants", docId), {
      name,
      location,
      category,
      city,
      url,
      photoUrl,
      number,
      lat,
      lng,
      updatedAt: new Date().toISOString(),
    });

    importedCount++;
    console.log(`Imported: ${name} -> ${docId}`);
  }

  console.log("Done importing restaurants.");
  console.log(`Imported: ${importedCount}`);
  console.log(`Skipped: ${skippedCount}`);
}

importRestaurants().catch((err) => {
  console.error("Import failed:", err);
});