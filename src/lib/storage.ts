/**
 * Tracker screenshot uploads to Firebase Storage.
 *
 * Images are shrunk and cached in IndexedDB first (see `lib/images.ts`), then
 * uploaded in the background. Only the resulting download URL is stored on the
 * bug document, so the tracker can render across devices. When Storage is not
 * configured (or the upload fails) the image stays in IndexedDB and the caller
 * keeps it in `pendingShots` for a later retry.
 */
import { deleteObject, getDownloadURL, ref, uploadBytes } from "firebase/storage";
import { getFirebase } from "../firebase";
import { isSyncActive } from "../sync";
import { imgGet } from "./images";

const RUN = "current";

/** Upload one IndexedDB-cached image for a bug. Returns the download URL or null. */
export async function uploadTrackerImage(idbId: string, bugId: string): Promise<string | null> {
  const fb = getFirebase();
  if (!fb?.storage || !isSyncActive()) return null;
  const o = await imgGet(idbId);
  if (!o?.url) return null;
  try {
    // `o.url` is a data URL produced by the shrinker; turn it into a Blob.
    const blob = await (await fetch(o.url)).blob();
    const r = ref(fb.storage, `tracker/${RUN}/${bugId}/${idbId}.jpg`);
    await uploadBytes(r, blob, { contentType: "image/jpeg" });
    return await getDownloadURL(r);
  } catch (err) {
    console.warn("[tracker] screenshot upload failed; keeping it on this device", err);
    return null;
  }
}

/** Best-effort removal of a bug's uploaded screenshots (used by soft-delete). */
export async function deleteTrackerImages(urls: string[]): Promise<void> {
  const fb = getFirebase();
  if (!fb?.storage || !isSyncActive() || !urls.length) return;
  for (const url of urls) {
    const path = pathFromDownloadUrl(url);
    if (!path) continue;
    try {
      await deleteObject(ref(fb.storage, path));
    } catch {
      /* already gone / no permission — ignore */
    }
  }
}

/** Upload one IndexedDB-cached image for a checklist. Returns the URL or null. */
export async function uploadCheckImage(idbId: string, checkId: string): Promise<string | null> {
  const fb = getFirebase();
  if (!fb?.storage || !isSyncActive()) return null;
  const o = await imgGet(idbId);
  if (!o?.url) return null;
  try {
    const blob = await (await fetch(o.url)).blob();
    const r = ref(fb.storage, `tracker/${RUN}/check-${checkId}/${idbId}.jpg`);
    await uploadBytes(r, blob, { contentType: "image/jpeg" });
    return await getDownloadURL(r);
  } catch (err) {
    console.warn("[checks] screenshot upload failed; keeping it on this device", err);
    return null;
  }
}

/** Best-effort removal of a checklist's uploaded screenshots (soft-delete). */
export async function deleteCheckImages(urls: string[]): Promise<void> {
  const fb = getFirebase();
  if (!fb?.storage || !isSyncActive() || !urls.length) return;
  for (const url of urls) {
    const path = pathFromDownloadUrl(url);
    if (!path) continue;
    try {
      await deleteObject(ref(fb.storage, path));
    } catch {
      /* already gone / no permission — ignore */
    }
  }
}

/**
 * Extract the Storage object path from a Firebase download URL, e.g.
 * `https://firebasestorage.googleapis.com/v0/b/<bucket>/o/tracker%2F...jpg?alt=media`
 * → `tracker/...jpg`.
 */
function pathFromDownloadUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const marker = u.pathname.indexOf("/o/");
    if (marker < 0) return null;
    return decodeURIComponent(u.pathname.slice(marker + 3));
  } catch {
    return null;
  }
}
