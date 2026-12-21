#!/bin/sh
# Publish only the public landing page to the gh-pages branch.
set -eu
cd "$(dirname "$0")/.."
remote=$(git remote get-url origin)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git init -q -b gh-pages "$stage"
git -C "$stage" remote add origin "$remote"
if git ls-remote --exit-code origin refs/heads/gh-pages >/dev/null; then
  git -C "$stage" fetch -q --depth=1 origin gh-pages
  git -C "$stage" reset --soft FETCH_HEAD
fi
cp site/index.html site/style.css site/page.js site/llms.txt site/sitemap.xml site/geist.woff2 site/OFL.txt "$stage/"
mkdir "$stage/assets"
cp assets/logo.svg assets/preview.png assets/preview-history.png assets/preview-cache.png "$stage/assets/"
cd "$stage"
touch .nojekyll
git add -A
git diff --cached --quiet && exit 0
git commit -qm 'docs: publish Context Intelligence landing page'
git push origin HEAD:gh-pages
