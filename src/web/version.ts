import type { ImageVersion } from "../updates.ts";
import packageJson from "../../package.json";
import buildInfo from "../build-info.json";

const BUILD_REVISION =
    typeof buildInfo.revision === "string" && /^[a-f0-9]{7,64}$/i.test(buildInfo.revision) ? buildInfo.revision.slice(0, 12) : null;

/** Version of the running panel, from build info when available. */
export const VERSION =
    buildInfo.version === "dev" ? `${packageJson.version}-dev${BUILD_REVISION ? ` + ${BUILD_REVISION}` : ""}` : packageJson.version;

/** Human-readable version label for an image. */
export function versionText(version: ImageVersion): string {
    return version.version ?? (version.created ? `built ${version.created}` : (version.digest ?? "unknown version"));
}
