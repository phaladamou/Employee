#!/usr/bin/env bash
# One-command installer for Employee.
# Usage: curl -fsSL https://raw.githubusercontent.com/phaladamou/employee/main/install.sh | bash
set -euo pipefail

REPO="phaladamou/employee"
BRANCH="${EMPLOYEE_BRANCH:-main}"
INSTALL_DIR="${EMPLOYEE_DIR:-$HOME/.employee-agent}"
BIN_DIR="$HOME/.local/bin"

fail() { echo "error: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "missing required tool: $1"; }

need curl
need tar
need node
need npm

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" != "20" ] && [ "$NODE_MAJOR" != "22" ]; then
  fail "Node.js 20 or 22 is required (found $(node --version)). better-sqlite3 has no prebuilds for other versions."
fi

if [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]; then
  fail "$INSTALL_DIR already exists and is not empty. Remove it or set EMPLOYEE_DIR to another path."
fi
mkdir -p "$INSTALL_DIR"

echo "==> Downloading $REPO@$BRANCH ..."
curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" -o /tmp/employee.tgz || fail "download failed"
tar xzf /tmp/employee.tgz -C "$INSTALL_DIR" --strip-components=1
rm -f /tmp/employee.tgz

cd "$INSTALL_DIR"
echo "==> Installing dependencies (this takes a minute) ..."
npm install --no-audit --no-fund || echo "warn: npm install reported errors, verifying..."

sqlite_ok() {
  node -e "const D=require('better-sqlite3');new D(':memory:');console.log('sqlite-ok')" 2>/dev/null | grep -q sqlite-ok
}

if ! sqlite_ok; then
  echo "==> Native binding missing, fetching prebuild directly ..."
  SQLITE_VER="$(node -p 'require("./node_modules/better-sqlite3/package.json").version')"
  ABI="v$(node -p 'process.versions.modules')"
  OS="$(uname -s)"
  case "$OS" in
    Linux) OS="linux" ;;
    Darwin) OS="darwin" ;;
    MINGW*|MSYS*|CYGWIN*|Windows*) OS="win32" ;;
    *) fail "unsupported OS for prebuild download: $OS" ;;
  esac
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) ARCH="x64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *) fail "unsupported architecture for prebuild download: $ARCH" ;;
  esac
  URL="https://github.com/WiseLibs/better-sqlite3/releases/download/v${SQLITE_VER}/better-sqlite3-v${SQLITE_VER}-node-${ABI}-${OS}-${ARCH}.tar.gz"
  curl -fsSL "$URL" -o /tmp/sqlite-prebuild.tgz || fail "prebuild download failed ($URL)"
  mkdir -p node_modules/better-sqlite3
  tar xzf /tmp/sqlite-prebuild.tgz -C node_modules/better-sqlite3
  rm -f /tmp/sqlite-prebuild.tgz
fi
sqlite_ok || fail "better-sqlite3 is unusable. Install build tools (python3, make, a C++ compiler) and run 'npm rebuild better-sqlite3' in $INSTALL_DIR."
echo "==> Native binding OK."

echo "==> Building ..."
./node_modules/.bin/tsc || fail "TypeScript build failed"

mkdir -p "$BIN_DIR"
for bin in employee employee-tui; do
  target="dist/index.js"
  [ "$bin" = "employee-tui" ] && target="dist/tui/index.js"
  cat > "$BIN_DIR/$bin" <<EOF
#!/usr/bin/env sh
exec node "$INSTALL_DIR/$target" "\$@"
EOF
  chmod +x "$BIN_DIR/$bin"
done

if [ ! -f "$INSTALL_DIR/.env" ]; then
  cp "$INSTALL_DIR/.env.example" "$INSTALL_DIR/.env"
  echo "==> Created $INSTALL_DIR/.env (add your EMPLOYEE_API_KEY)."
fi

echo ""
echo "Done! Binaries installed to $BIN_DIR (employee, employee-tui)."
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "Add it to your PATH: export PATH=\"\$HOME/.local/bin:\$PATH\" (put this in ~/.bashrc or ~/.zshrc)." ;;
esac
echo "Next: edit $INSTALL_DIR/.env (set EMPLOYEE_API_KEY), then run: employee-tui"
