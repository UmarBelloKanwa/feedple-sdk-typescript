# 1. Standard Patch Update (default: 1.0.0 -> 1.0.1):
# ./release.sh
# 2. Minor Feature Release (1.0.0 -> 1.1.0):
# ./release.sh minor
# 3. Major Breaking Release (1.0.0 -> 2.0.0):
# ./release.sh major


#!/usr/bin/env bash
set -e

# Change to script directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "=========================================="
echo "🚀 Starting Feedple TypeScript SDK Release"
echo "=========================================="

# 0. Fail fast BEFORE touching any version: publishing needs an npm login (`npm login`).
if ! NPM_USER=$(npm whoami 2>/dev/null) || [ -z "$NPM_USER" ]; then
    echo "❌ Not logged in to npm. Run 'npm login' first, then re-run ./release.sh."
    echo "   (Nothing was changed: no version bump, no tests, no publish.)"
    exit 1
fi
echo "👤 npm user: $NPM_USER"

# 1. Determine version bump type (default: patch)
BUMP_TYPE="${1:-patch}"

echo "📦 Auto-incrementing version ($BUMP_TYPE)..."
npm version "$BUMP_TYPE" --no-git-tag-version

VERSION=$(node -p "require('./package.json').version")
echo "📌 New Package Version: v$VERSION"

# 2. Run Typecheck and Tests
echo "🧪 Running typecheck and unit tests..."
npm run typecheck
npm run test

# 3. Clean old build artifacts and Build
echo "🧹 Cleaning and building production artifacts..."
rm -rf dist
npm run build

# 4. Dry-run package verification
echo "🔍 Checking package contents..."
npm pack --dry-run

# 5. Publish to npm Registry
echo "📤 Publishing feedple-sdk@$VERSION to npm..."
npm publish

# 6. Optional Git commit and tag
if [ -d .git ]; then
    echo "🏷️ Creating Git commit and tag..."
    git add package.json package-lock.json src/version.ts
    git commit -m "release: v$VERSION" || true
    git tag "v$VERSION" || true
fi

echo "=========================================="
echo "✅ Feedple SDK v$VERSION released successfully to npm!"
echo "=========================================="
