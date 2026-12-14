#!/usr/bin/env bash
set -euo pipefail

# Work around actions/runner-images#15501: on some AWS Ubuntu 26.04 runners
# (image 20261207.23.1), cloud-init leaves /etc/apt/sources.list.d/ubuntu.sources
# at 0 bytes so apt only sees packages.microsoft.com and cannot install any
# Ubuntu package (for example Playwright browser dependencies or zlib1g-dev).

if [ "${RUNNER_OS:-$(uname -s)}" != "Linux" ]; then
  exit 0
fi

apt_root="${NEURODESK_APT_ROOT:-}"
os_release="${apt_root}/etc/os-release"
if [ ! -r "$os_release" ]; then
  exit 0
fi

os_id=""
codename=""
while IFS='=' read -r key value || [ -n "$key" ]; do
  value="${value%\"}"
  value="${value#\"}"
  value="${value%\'}"
  value="${value#\'}"
  case "$key" in
    ID) os_id="$value" ;;
    VERSION_CODENAME) codename="$value" ;;
  esac
done < "$os_release"

if [ "$os_id" != "ubuntu" ]; then
  exit 0
fi

run_root() {
  if [ -n "$apt_root" ] || [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    sudo "$@"
  fi
}

sources_dir="${apt_root}/etc/apt/sources.list.d"
apt_conf_dir="${apt_root}/etc/apt/apt.conf.d"
sources_list="${apt_root}/etc/apt/sources.list"
ubuntu_sources="${sources_dir}/ubuntu.sources"
mirrors_file="${apt_root}/etc/apt/apt-mirrors.txt"
keyring="${apt_root}/usr/share/keyrings/ubuntu-archive-keyring.gpg"

run_root rm -f "${sources_dir}/google-chrome.list" "${sources_dir}/google-chrome.sources"
# The hosted Resolute image includes Microsoft's Ubuntu feed. Its InRelease
# can return 403 and abort apt update before Playwright installs Ubuntu packages.
# Keep signature verification intact and leave other runner images untouched.
if [ "$codename" = resolute ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ]; then
  for feed in "$sources_dir"/microsoft-prod.{list,sources}; do
    if [ -f "$feed" ] && grep -Eq 'https?://packages[.]microsoft[.]com/ubuntu/26[.]04/prod/?([[:space:]]|$)' "$feed"; then
      run_root mv -- "$feed" "$feed.disabled"
    fi
  done
fi
run_root mkdir -p "$apt_conf_dir"
printf 'Acquire::Retries "5";\n' | run_root tee "${apt_conf_dir}/99-ci-retries" > /dev/null

# Ubuntu 22.04 configures archive sources in /etc/apt/sources.list.
if [ -r "$sources_list" ] && grep -Eq '^[[:space:]]*deb[[:space:]]' "$sources_list"; then
  exit 0
fi

mirrors_ok=false
if [ -s "$mirrors_file" ] && grep -Eq '^[[:space:]]*https?://' "$mirrors_file"; then
  mirrors_ok=true
fi

# Ubuntu 24.04+ configures archive sources in DEB822 ubuntu.sources.
if [ -r "$ubuntu_sources" ] && grep -Eq '^[[:space:]]*URIs:[[:space:]]*[^[:space:]]' "$ubuntu_sources"; then
  if ! grep -Eq '^[[:space:]]*URIs:[[:space:]]*mirror\+file:/etc/apt/apt-mirrors\.txt([[:space:]]|$)' "$ubuntu_sources" || [ "$mirrors_ok" = "true" ]; then
    exit 0
  fi
fi

if [ -z "$codename" ]; then
  echo "::error::Ubuntu apt sources are empty or missing and VERSION_CODENAME is unset in ${os_release}" >&2
  exit 1
fi

if [ ! -r "$keyring" ]; then
  echo "::error::Ubuntu apt sources are empty or missing and keyring ${keyring} was not found" >&2
  exit 1
fi

if [ "$mirrors_ok" = "true" ]; then
  main_uri="mirror+file:/etc/apt/apt-mirrors.txt"
  security_uri="mirror+file:/etc/apt/apt-mirrors.txt"
else
  arch="${NEURODESK_DPKG_ARCH:-$(dpkg --print-architecture 2>/dev/null || uname -m)}"
  case "$arch:$codename" in
    amd64:*|i386:*|x86_64:*)
      main_uri="https://archive.ubuntu.com/ubuntu/"
      security_uri="https://security.ubuntu.com/ubuntu/"
      ;;
    *:jammy|*:noble)
      main_uri="http://ports.ubuntu.com/ubuntu-ports/"
      security_uri="http://ports.ubuntu.com/ubuntu-ports/"
      ;;
    *)
      # Ubuntu 26.04 (resolute) merged arm64 into archive.ubuntu.com.
      main_uri="https://archive.ubuntu.com/ubuntu/"
      security_uri="https://security.ubuntu.com/ubuntu/"
      ;;
  esac
fi

echo "::warning title=Repaired empty Ubuntu apt sources::${ubuntu_sources} had no usable Ubuntu archive URIs (ImageOS=${ImageOS:-unknown} ImageVersion=${ImageVersion:-unknown}); restoring ${codename} DEB822 sources via ${main_uri} (actions/runner-images#15501)."

run_root mkdir -p "$sources_dir"
tmp_file="$(mktemp)"
trap 'rm -f "$tmp_file"' EXIT
cat > "$tmp_file" <<EOF
Types: deb
URIs: ${main_uri}
Suites: ${codename} ${codename}-updates ${codename}-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: ${security_uri}
Suites: ${codename}-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
run_root install -m 0644 "$tmp_file" "$ubuntu_sources"
