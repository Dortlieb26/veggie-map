import { initializeApp } from "firebase/app";
import { getFirestore } from "firebase/firestore";
import { getAuth } from "firebase/auth";
import { getStorage } from "firebase/storage";

const firebaseConfig = {
  apiKey: "AIzaSyCD4jIRvE90OA9IS6GDEdH6cn478HEs9kM",
  authDomain: "veggiemap-30045.firebaseapp.com",
  projectId: "veggiemap-30045",
  storageBucket: "veggiemap-30045.firebasestorage.app",
  messagingSenderId: "215710263618",
  appId: "1:215710263618:web:b79e0d6c0b9123c00780db",
};

const app = initializeApp(firebaseConfig);

export const db = getFirestore(app);
export const auth = getAuth(app);
export const storage = getStorage(app);