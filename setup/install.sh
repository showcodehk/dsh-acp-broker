#!/usr/bin/env bash
#
# Install the dsh-acp-broker plugin into a DSH profile.
#
#   curl -fsSL https://raw.githubusercontent.com/showcodehk/dsh-acp-broker/main/setup/install.sh | bash
#
# Options (environment variables):
#   DSH_PROFILE               profile to install into           (default: desktop)
#   DSH_BIN                   path to the dsh CLI               (default: auto-detect)
#   DSH_ACP_BROKER_URL        download URL for the tarball      (default: latest release)
#   DSH_ACP_BROKER_PKG        local tarball, skips the download (for offline installs)
#   DSH_ACP_BROKER_CACHE      cache directory                   (default: ~/.dsh/.plugin-cache)
#   DSH_ACP_BROKER_INSECURE   1 = skip certificate checks       (for self-signed mirrors)
#
set -euo pipefail

# Where the release lives. Moving hosts means editing this block only - the three
# install commands stay identical.
HOST="https://github.com"
OWNER="showcodehk"
REPO="dsh-acp-broker"
PACKAGE="dsh-acp-broker"

# The `latest/download` alias is a permanent URL: it resolves to the asset of the
# newest non-draft, non-prerelease release. That is why the published asset keeps
# the same name in every release - the alias matches the name exactly, so a
# version-carrying name would change the URL on every bump.
URL="${DSH_ACP_BROKER_URL:-${HOST}/${OWNER}/${REPO}/releases/latest/download/${PACKAGE}.tgz}"

PROFILE="${DSH_PROFILE:-desktop}"
# Fixed name on disk so the recorded `file:` dependency never dangles when a new
# version appears; re-installs overwrite it in place.
CACHE_NAME="${PACKAGE}.tgz"

# A self-signed host needs the check skipped. Off by default; GitHub does not
# need it, so this only matters for a mirrored or internal staging deployment.
CURL_FLAGS="-fsSL"
if [ "${DSH_ACP_BROKER_INSECURE:-0}" = "1" ]; then
  CURL_FLAGS="$CURL_FLAGS -k"
fi

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

WGET_FLAGS="-q"
if [ "${DSH_ACP_BROKER_INSECURE:-0}" = "1" ]; then
  WGET_FLAGS="$WGET_FLAGS --no-check-certificate"
fi

# fetch_to <url> [outfile] - stdout when no outfile is given.
fetch_to() {
  if command -v curl >/dev/null 2>&1; then
    if [ -n "${2:-}" ]; then curl $CURL_FLAGS "$1" -o "$2"; else curl $CURL_FLAGS "$1"; fi
  elif command -v wget >/dev/null 2>&1; then
    if [ -n "${2:-}" ]; then wget $WGET_FLAGS "$1" -O "$2"; else wget $WGET_FLAGS "$1" -O -; fi
  else
    die "curl or wget is required"
  fi
}

# DeepSeek Harness Desktop registers its `dsh` command at /usr/local/bin/dsh
# on macOS and ~/.local/bin/dsh on Linux (Manage dsh Command). Without that
# command the macOS app still bundles the CLI at
# Contents/Resources/runtime/cli/bin/dsh. /usr/local/bin/dsh is also where
# `npm install -g @deepseek-ai/dsh` lands under the default system prefix.
find_dsh() {
  if [ -n "${DSH_BIN:-}" ]; then
    printf '%s' "$DSH_BIN"
    return 0
  fi
  if command -v dsh >/dev/null 2>&1; then
    command -v dsh
    return 0
  fi
  case "$(uname -s 2>/dev/null || true)" in
    Darwin)
      for candidate in \
        "/usr/local/bin/dsh" \
        "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
        "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
      do
        if [ -x "$candidate" ]; then
          printf '%s' "$candidate"
          return 0
        fi
      done
      ;;
    *)
      for candidate in \
        "$HOME/.local/bin/dsh" \
        "/usr/local/bin/dsh"
      do
        if [ -x "$candidate" ]; then
          printf '%s' "$candidate"
          return 0
        fi
      done
      ;;
  esac
  return 1
}

if [ -n "${DSH_BIN:-}" ] && [ ! -x "$DSH_BIN" ]; then
  die "DSH_BIN is set but not executable: $DSH_BIN"
fi

if ! DSH=$(find_dsh); then
  say "dsh CLI not found."
  say "Set DSH_BIN to the dsh executable, or add dsh to PATH."
  case "$(uname -s 2>/dev/null || true)" in
    Darwin)
      say "On macOS, run Manage dsh Command... -> Install inside DeepSeek Harness (installs /usr/local/bin/dsh),"
      say "or set DSH_BIN to the bundled CLI:"
      say "  /Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
      ;;
    *)
      say "On Linux, the desktop app installs ~/.local/bin/dsh (add it to PATH), or install the npm CLI:"
      say "  npm install -g @deepseek-ai/dsh"
      ;;
  esac
  exit 1
fi

# Quit the app first: `--profile` refuses to run while the desktop host is open.
# The macOS bundle and process are "DeepSeek Harness"; Windows uses no space.
if pgrep -f "DeepSeek[ ]*Harness" >/dev/null 2>&1; then
  say "Quit DeepSeek Harness completely (including the tray icon), then run this again."
  die "the desktop host is still running"
fi

# The profile records a `file:` dependency pointing at wherever the tarball
# lived, so it must outlive this script. A fixed cache path also keeps re-installs
# predictable; a temp directory would be deleted and break the next pnpm run.
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
CACHE="${DSH_ACP_BROKER_CACHE:-$DSH_HOME/.plugin-cache}"
mkdir -p "$CACHE"
TGZ="$CACHE/$CACHE_NAME"

if [ -n "${DSH_ACP_BROKER_PKG:-}" ]; then
  say "using local package: $DSH_ACP_BROKER_PKG"
  if [ "$DSH_ACP_BROKER_PKG" != "$TGZ" ]; then
    cp "$DSH_ACP_BROKER_PKG" "$TGZ" || die "cannot read $DSH_ACP_BROKER_PKG"
  fi
else
  say "downloading $URL"
  fetch_to "$URL" "$TGZ" || die "download failed: $URL"
fi

[ -s "$TGZ" ] || die "downloaded file is empty: $TGZ"

# Removing first keeps re-installs honest: pnpm matches a `file:` dependency by
# path + version, so re-adding the same asset would report "Already up to date"
# and leave the previous copy in place.
say "removing any previous copy"
"$DSH" plugin --profile "$PROFILE" remove "$PACKAGE" >/dev/null 2>&1 || true

# `remove` leaves a symlink behind when the package was installed from a
# directory; pnpm does not clean it up.
STALE="$DSH_HOME/profiles/$PROFILE/node_modules/$PACKAGE"
if [ -e "$STALE" ] || [ -L "$STALE" ]; then
  rm -rf "$STALE"
fi

say "installing into profile '$PROFILE'"
"$DSH" plugin --profile "$PROFILE" add "$TGZ"

say ""
say "done. Restart DeepSeek Harness; the plugin then appears in its settings page."
say "broker.config.json is optional: without it the broker runs with defaults."