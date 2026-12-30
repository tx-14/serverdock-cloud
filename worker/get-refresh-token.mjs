// One-time local helper: Microsoft device-code flow via prismarine-auth.
// Prints ONLY the device code + profile name. Writes the refresh token to
// ./.refresh-token.txt (gitignored, mode 600). Never prints the token itself.
import pkg from "./node_modules/prismarine-auth/index.js";
const { Authflow, Titles } = pkg;
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const LABEL = "serverdock-worker";
const profilesFolder = "./worker-profiles";

const authflow = new Authflow(LABEL, profilesFolder, {
  flow: "live",
  authTitle: Titles.MinecraftNintendoSwitch,
}, (data) => {
  console.log("DEVICE_CODE:" + data.user_code);
  const base = data.verification_uri || "https://www.microsoft.com/link";
  console.log("DEVICE_URL:" + (data.verification_uri_complete || `${base}${base.includes("?") ? "&" : "?"}otc=${data.user_code}`));
  console.log("DEVICE_MESSAGE:" + String(data.message || "").replace(/\s+/g, " ").slice(0, 300));
});

const { profile } = await authflow.getMinecraftJavaToken({ fetchProfile: true });
if (!profile || profile.error) {
  console.error("PROFILE_FAILED");
  process.exit(1);
}

const hash = crypto.createHash("sha1").update(LABEL, "binary").digest("hex").substr(0, 6);
const cacheFile = path.join(profilesFolder, `${hash}_live-cache.json`);
const cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
const rt = cache?.token?.refresh_token;
if (!rt) {
  console.error("NO_REFRESH_TOKEN_IN_CACHE");
  process.exit(1);
}

fs.writeFileSync("./.refresh-token.txt", rt, { mode: 0o600 });
console.log("TOKEN_SAVED profile=" + profile.name + " id=" + profile.id);
