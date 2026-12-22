/**
 * Reviewed local image build recipes. These are operator documentation in
 * executable form: the panel displays and copies the script, but intentionally
 * does not execute it. Adding an entry is a reviewed source change, not a
 * remote catalog or user-supplied command.
 */
export interface ImageBuildRecipe {
    id: string;
    label: string;
    summary: string;
    /** Local tag the script produces. */
    image: string;
    /** Project or upstream source reviewed before adding the recipe. */
    sourceUrl: string;
    /** Complete shell script to paste in an SSH session on the host. */
    script: string;
    /** Quick read-only check after a successful build. */
    verify: string;
    notes: string[];
}

const FRAPPE_LMS_SCRIPT = `(
set -eu

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT

git clone https://github.com/frappe/frappe_docker.git "$workdir/frappe_docker"
cd "$workdir/frappe_docker"

cat > "$workdir/apps.json" <<'APPS_JSON'
[
  {
    "url": "https://github.com/frappe/payments",
    "branch": "version-16"
  },
  {
    "url": "https://github.com/frappe/lms",
    "branch": "version-16"
  }
]
APPS_JSON

DOCKER_BUILDKIT=1 docker build \\
  --pull \\
  --build-arg=FRAPPE_PATH=https://github.com/frappe/frappe \\
  --build-arg=FRAPPE_BRANCH=version-16 \\
  --build-arg=CACHE_BUST="$(date -u +%Y%m%d%H%M%S)" \\
  --secret id=apps_json,src="$workdir/apps.json" \\
  --tag=frappe-lms:local \\
  --file=images/layered/Containerfile \\
  "$workdir/frappe_docker"
)
`;

const FRAPPE_LMS_VERIFY = `docker run --rm frappe-lms:local ls /home/frappe/frappe-bench/apps/
# Expected: frappe, lms and payments`;

export const IMAGE_BUILD_RECIPES: readonly ImageBuildRecipe[] = [
    {
        id: "frappe-lms-16",
        label: "Frappe LMS 16",
        summary: "Build a local Frappe LMS image with the payments app, using the layered Frappe Docker image.",
        image: "frappe-lms:local",
        sourceUrl: "https://github.com/frappe/frappe_docker",
        script: FRAPPE_LMS_SCRIPT,
        verify: FRAPPE_LMS_VERIFY,
        notes: [
            "The build takes several minutes and downloads large dependencies.",
            "Run it in an SSH session on the Docker host; the panel does not execute build scripts.",
            "Review upstream branch names before building a new major Frappe version.",
        ],
    },
];
