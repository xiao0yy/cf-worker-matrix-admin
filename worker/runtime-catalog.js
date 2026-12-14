// Shared by the publisher and the Worker. Preserve the exact manifest bytes:
// the VPS uses the resulting SHA-256 to verify the copy inside the archive.
export const maxCatalogBytes = 128 * 1024;
export const releaseRoot = "https://github.com/xiao0yy/cf-worker-matrix-admin/releases";
export const stableTag = (tag) => typeof tag === "string" &&
  /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(tag);

export async function readCatalog(catalog, latest) {
  const entries = catalog?.releases;
  if (catalog?.schema !== 1 || !stableTag(latest) || !Array.isArray(entries) ||
      !entries.length || entries.length > 5 || entries[0]?.tag !== latest)
    throw new Error("Invalid runtime catalog");
  const releases = [];
  for (const {tag, manifest, checksums} of entries) {
    if (!stableTag(tag) || typeof manifest !== "string" || typeof checksums !== "string" ||
        (releases.length && tag.slice(1).localeCompare(releases.at(-1).version, "en", {numeric:true}) >= 0))
      throw new Error("Invalid release order or fields");
    const info = JSON.parse(manifest);
    const lines = checksums.trimEnd().split("\n");
    const files = new Map();
    for (const line of lines) {
      const match = /^([a-f0-9]{64})  (\S+)$/.exec(line);
      if (!match || files.has(match[2])) throw new Error("Invalid or duplicate checksum");
      files.set(match[2], match[1]);
    }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(manifest));
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    if (files.get("manifest.json") !== hash || !files.has("matrix-admin-linux-amd64.tar.gz") ||
        info.schema !== 1 || info.project !== "matrix-admin" || info.version !== tag.slice(1) ||
        !/^[a-f0-9]{40}$/.test(info.commit) || info.platform !== "linux/amd64" ||
        info.runtime !== "native-go-v1" || info.control_protocol !== 1 ||
        info.mailbox_protocol !== 1 || !Array.isArray(info.recovery_readers) ||
        !info.recovery_readers.includes(2))
      throw new Error("Invalid runtime manifest or checksums for " + tag);
    releases.push({
      version: info.version, manifest_sha256: hash, commit: info.commit,
      url: releaseRoot + "/tag/" + tag,
    });
  }
  return releases;
}
