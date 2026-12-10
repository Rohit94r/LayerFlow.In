#!/usr/bin/env bash
#
# LayerFlow Terminal (lf) — one-line installer (macOS / Linux / Windows via Git Bash/WSL).
#
#   curl -fsSL https://raw.githubusercontent.com/Rohit94r/LayerFlow.In/main/terminal/scripts/install.sh | bash
#
# Downloads the latest lf release from the public binary repo
# (Rohit94r/layerflow-releases), verifies its SHA-256 checksum, installs it
# to ~/.local/bin, adds a `layerflow` alias, and (unless --no-modify-path)
# adds the folder to your shell's PATH.
#
# Options:
#   -h, --help              Show usage
#   -v, --version <ver>     Install a specific version (default: latest)
#       --no-modify-path    Don't touch shell config files
#   LF_INSTALL_DIR=PATH     Install dir (default: ~/.local/bin)
#   LF_VERSION=x.y.z        Pin a version (env alternative to --version)
#   LF_REQUIRE_SIGNATURE=1  Refuse to install unless checksums.txt carries a valid
#                           cosign signature (needs `cosign` installed). Without it,
#                           the signature is verified when cosign is present and
#                           skipped with a notice when it is not.
#
# Verification: the SHA-256 of the archive must match checksums.txt (always,
# no way to skip). checksums.txt itself is signed in CI with cosign keyless
# (GitHub OIDC); when `cosign` is installed the signature is checked first and
# must come from this repository's release workflow on a v* tag.

set -euo pipefail

REPO="Rohit94r/layerflow-releases"
APP="lf"
ALIAS="layerflow"
INSTALL_DIR="${LF_INSTALL_DIR:-${INSTALL_DIR:-$HOME/.local/bin}}"
VERSION="latest"

# LayerFlow brand orange (#f97316).
say() { printf '\033[1;38;2;249;115;22m[layerflow]\033[0m %s\n' "$*"; }
good() { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
# spin MESSAGE CMD...: run CMD with an orange spinner on a terminal, so slow steps never look frozen.
spin() {
  local msg="$1"; shift
  if [ ! -t 2 ]; then "$@"; return; fi
  "$@" &
  local pid=$! i=0 rc=0
  local frames=('⠋' '⠙' '⠹' '⠸' '⠼' '⠴' '⠦' '⠧' '⠇' '⠏')
  while kill -0 "$pid" 2>/dev/null; do
    printf '\r\033[38;2;249;115;22m%s\033[0m %s' "${frames[i % 10]}" "$msg" >&2
    i=$((i + 1)); sleep 0.08
  done
  wait "$pid" || rc=$?
  printf '\r\033[2K' >&2
  return "$rc"
}
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[layerflow] error:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
LayerFlow Terminal installer

Usage: install.sh [options]

Options:
    -h, --help              Show this help message
    -v, --version <ver>     Install a specific version (e.g. 0.2.20)
        --no-modify-path    Don't modify shell config files (.zshrc, .bashrc, …)

Examples:
    curl -fsSL https://layerflow.dev/install | bash
    curl -fsSL https://layerflow.dev/install | bash -s -- --version 0.2.20
EOF
}

no_modify_path=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    -v|--version)
      [[ -n "${2:-}" ]] || die "--version requires an argument"
      VERSION="$2"; shift 2 ;;
    --no-modify-path) no_modify_path=true; shift ;;
    *) die "unknown option '$1' (see --help)" ;;
  esac
done

command -v curl >/dev/null 2>&1 || die "'curl' is required but not installed"

# ── Detect OS / arch ───────────────────────────────────────────────────────
case "$(uname -s)" in
  Darwin*)          os=darwin ;;
  Linux*)           os=linux ;;
  MINGW*|MSYS*|CYGWIN*) os=windows ;;
  *) die "unsupported OS: $(uname -s)" ;;
esac
case "$(uname -m)" in
  x86_64|amd64)            arch=amd64 ;;
  arm64|aarch64)           arch=arm64 ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

# ── Resolve version + artifact ─────────────────────────────────────────────
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [ "$VERSION" = "latest" ]; then
  # Follow the /releases/latest redirect (no GitHub API: that is rate-limited
  # to 60 requests/hour per IP and fails behind shared NAT/CI).
  spin "Finding the latest release…" \
    curl -fsSLI --connect-timeout 10 --retry 3 -o /dev/null -w '%{url_effective}' \
    "https://github.com/${REPO}/releases/latest" -o /dev/null --stderr /dev/null >"$TMP/latest" || true
  TAG="$(sed -n 's#.*/tag/##p' "$TMP/latest" 2>/dev/null || true)"
  [ -n "$TAG" ] || die "could not determine latest release from ${REPO}"
else
  TAG="v${VERSION#v}"
fi
VERSION="${TAG#v}"
BASE="https://github.com/${REPO}/releases/download/${TAG}"

if [ "$os" = windows ]; then
  ARCHIVE="lf_${VERSION}_${os}_${arch}.zip"
else
  ARCHIVE="lf_${VERSION}_${os}_${arch}.tar.gz"
fi
[ "$os" != windows ] || command -v unzip >/dev/null 2>&1 || die "'unzip' is required for Windows installs"


say "Downloading ${APP} ${VERSION} (${os}/${arch})…"
# GitHub's download CDN sometimes stalls a connection at 0 bytes for a minute
# or more. Abort any connection that moves < 10 KB/s for 15 s and retry, so a
# stall costs seconds instead of minutes.
dl() { curl -fSL --connect-timeout 10 --speed-limit 10240 --speed-time 15 \
  --retry 4 --retry-delay 1 --retry-all-errors "$@"; }
if [ -t 1 ]; then
  dl -# "${BASE}/${ARCHIVE}" -o "${TMP}/${ARCHIVE}"
else
  dl -s "${BASE}/${ARCHIVE}" -o "${TMP}/${ARCHIVE}"
fi

# ── Verify SHA-256 against checksums.txt ───────────────────────────────────
# Fail closed: nothing is installed unless the archive matches the published
# checksum.
if command -v sha256sum >/dev/null 2>&1; then
  HASH="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  HASH="shasum -a 256"
else
  die "no sha256 tool found (need sha256sum or shasum) — refusing to install an unverified binary"
fi
spin "Fetching checksums…" dl -s -o "$TMP/checksums.txt" "${BASE}/checksums.txt" ||
  die "could not download checksums.txt for ${TAG} — refusing to install an unverified binary"
# ── Verify the signature on checksums.txt (cosign, keyless) ───────────────
# A matching checksum only proves the archive is the one checksums.txt lists; it
# cannot say who wrote checksums.txt. The release workflow signs it with cosign
# (Sigstore keyless, bound to its GitHub OIDC identity). Pin that identity: a
# signature from any other repository or workflow is rejected.
SIG_IDENTITY_REGEXP='^https://github\.com/Rohit94r/LayerFlow\.In/\.github/workflows/release\.yml@refs/tags/v[0-9]'
SIG_ISSUER='https://token.actions.githubusercontent.com'
if command -v cosign >/dev/null 2>&1; then
  if curl -fsSL -o "$TMP/checksums.txt.sigstore.json" "${BASE}/checksums.txt.sigstore.json" 2>/dev/null; then
    cosign verify-blob \
      --bundle "$TMP/checksums.txt.sigstore.json" \
      --certificate-identity-regexp "$SIG_IDENTITY_REGEXP" \
      --certificate-oidc-issuer "$SIG_ISSUER" \
      "$TMP/checksums.txt" >/dev/null 2>&1 ||
      die "the signature on checksums.txt for ${TAG} is INVALID — refusing to install"
    good "Signature verified (cosign: signed by the LayerFlow release workflow)."
  elif [ "${LF_REQUIRE_SIGNATURE:-0}" = 1 ]; then
    die "no signature published for ${TAG} and LF_REQUIRE_SIGNATURE=1 — refusing to install"
  else
    warn "no signature published for ${TAG} (releases before signing was added have none); relying on the SHA-256 check"
  fi
elif [ "${LF_REQUIRE_SIGNATURE:-0}" = 1 ]; then
  die "LF_REQUIRE_SIGNATURE=1 but 'cosign' is not installed (https://docs.sigstore.dev/cosign/system_config/installation/)"
else
  say "cosign not found: skipping the signature check (the SHA-256 check still runs). Install cosign to verify who built this release."
fi
EXPECTED="$(awk -v a="$ARCHIVE" '$2==a {print $1}' "$TMP/checksums.txt")"
[ -n "$EXPECTED" ] || die "no checksum listed for ${ARCHIVE}"
GOT="$($HASH "$TMP/$ARCHIVE" | awk '{print $1}')"
[ "$EXPECTED" = "$GOT" ] || die "checksum mismatch for ${ARCHIVE}"
good "Checksum verified."

# ── Install ─────────────────────────────────────────────────────────────────
mkdir -p "$INSTALL_DIR"
if [ "$os" = windows ]; then
  spin "Unpacking lf…" unzip -oq "$TMP/$ARCHIVE" -d "$TMP"
  install -m 0755 "$TMP/lf.exe" "$INSTALL_DIR/lf.exe"
  cp -f "$INSTALL_DIR/lf.exe" "$INSTALL_DIR/$ALIAS.exe"
else
  spin "Unpacking lf…" tar -xzf "$TMP/$ARCHIVE" -C "$TMP"
  install -m 0755 "$TMP/lf" "$INSTALL_DIR/$APP"
  ln -sf "$APP" "$INSTALL_DIR/$ALIAS"
fi

good "Installed ${APP} ${VERSION} → ${INSTALL_DIR}"

# Anonymous install count (platform + version only; no IP stored). Silent and
# best-effort. Opt out with LF_NO_TELEMETRY=1.
if [ -z "${LF_NO_TELEMETRY:-}" ]; then
  curl -fsS -m 4 -X POST -H 'Content-Type: application/json' \
    -d "{\"os\":\"${os}\",\"arch\":\"${arch}\",\"version\":\"${VERSION}\",\"source\":\"sh\"}" \
    "https://layerflow.dev/api/telemetry/install" >/dev/null 2>&1 || true
fi

if [ "$os" != windows ]; then
  "$INSTALL_DIR/lf" --version >/dev/null 2>&1 \
    || "$INSTALL_DIR/lf" version >/dev/null 2>&1 \
    || die "installed binary failed to run"
fi

# ── Add to PATH ────────────────────────────────────────────────────────────
add_to_path() {
  local file="$1" line="$2"
  grep -Fxq "$line" "$file" 2>/dev/null && return
  printf '\n# layerflow\n%s\n' "$line" >> "$file"
  good "Added ${INSTALL_DIR} to PATH in ${file}"
}

if [ "$no_modify_path" = "false" ] && [[ ":$PATH:" != *":$INSTALL_DIR:"* ]]; then
  case "$(basename "${SHELL:-}")" in
    fish) add_to_path "$HOME/.config/fish/config.fish" "fish_add_path $INSTALL_DIR" ;;
    zsh)  add_to_path "${ZDOTDIR:-$HOME}/.zshrc" "export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
    *)    add_to_path "$HOME/.bashrc" "export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
  esac
fi

printf '\n'
if [[ ":$PATH:" == *":$INSTALL_DIR:"* ]] || [ "$no_modify_path" = "true" ]; then
  say "Run  lf  to start the terminal. Connect your workspace with /connect → LayerFlow (or: lf auth login)."
else
  say "Restart your terminal, or run:  source ~/.zshrc  (or ~/.bashrc)"
  say "Then run:  lf   and connect your workspace with /connect → LayerFlow"
fi