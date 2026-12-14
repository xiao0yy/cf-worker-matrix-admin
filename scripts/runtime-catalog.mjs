// CI only. The publish job already uses gh with the repository token. No
// credentials or GitHub API calls are needed by catalog readers.
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {maxCatalogBytes, readCatalog, stableTag} from "../worker/runtime-catalog.js";

const [assets, scratch] = process.argv.slice(2);
const tag = process.env.RELEASE_TAG;
if (!stableTag(tag)) throw new Error("Expected a stable release tag");
function entry(tag, dir) {
  return {
    tag, manifest: readFileSync(join(dir, "manifest.json"), "utf8"),
    checksums: readFileSync(join(dir, "SHA256SUMS"), "utf8"),
  };
}
const catalog = {schema:1, releases:[entry(tag, assets)]};
const gh = (...args) => execFileSync("gh", ["release", ...args], {encoding:"utf8"});
const compare = (a,b) => a.localeCompare(b, "en", {numeric:true});
const previous = JSON.parse(gh("list", "--exclude-drafts", "--exclude-pre-releases",
  "--limit", "20", "--json", "tagName")).map(r => r.tagName)
  .filter(v => stableTag(v) && compare(v,tag) < 0).sort((a,b) => compare(b,a));
for (const version of previous) {
  if (catalog.releases.length === 5) break;
  const {assets, isDraft, isPrerelease} = JSON.parse(gh("view", version, "--json", "assets,isDraft,isPrerelease"));
  if (isDraft || isPrerelease || !["manifest.json","SHA256SUMS","matrix-admin-linux-amd64.tar.gz"]
      .every(name => assets.some(a => a.name === name))) continue;
  const dir = join(scratch, version);
  gh("download", version, "--pattern", "manifest.json", "--pattern", "SHA256SUMS", "--dir", dir);
  catalog.releases.push(entry(version, dir));
}
await readCatalog(catalog, tag);
const output = JSON.stringify(catalog, null, 2) + "\n";
if (Buffer.byteLength(output) > maxCatalogBytes) throw new Error("Runtime catalog exceeds Worker limit");
process.stdout.write(output);
