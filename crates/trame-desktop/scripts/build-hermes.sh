#!/usr/bin/env bash
# DESCRIPTION: Build pinned static Hermes libraries and the matching bytecode compiler.
# USAGE: scripts/build-hermes.sh
# EXAMPLES: HERMES_BUILD_DIR="$PWD/.build/hermes-fresh" scripts/build-hermes.sh
set -euo pipefail
cd "$(dirname "$0")/.."
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
build=${HERMES_BUILD_DIR:-"$main/.build/hermes"}
source_dir=${HERMES_SOURCE_DIR:-"$(dirname "$build")/hermes-src"}
rev=820aa0d4b5fe5d3ed7900e1274211ef561081b3f
if [[ -x "$build/bin/hermesc" && -f "$build/lib/libhermesvmlean_a.a" &&
      -f "$build/lib/libhermesvm_a.a" && -f "$build/API/hermes/libcompileJS.a" && -f "$build/jsi/libjsi.a" && -f "$build/external/boost/boost_1_86_0/libs/context/libboost_context.a" &&
      -f "$source_dir/API/hermes/hermes.h" ]]; then
  exit 0
fi
if [[ ! -f "$source_dir/lib/VM/Runtime.cpp" ]]; then
  checkout=${HERMES_CHECKOUT:-"$(dirname "$main")/explore-libs/hermes"}
  mkdir -p "$source_dir"
  if [[ -f "$checkout/lib/VM/Runtime.cpp" && $(git -C "$checkout" rev-parse HEAD) == "$rev" ]]; then
    git -C "$checkout" archive "$rev" | tar -x -C "$source_dir"
  else
    curl -fsSL --retry 2 "https://codeload.github.com/facebook/hermes/tar.gz/$rev" |
      tar -xz --strip-components=1 -C "$source_dir"
  fi
fi
if [[ -f "$build/CMakeCache.txt" ]] &&
   ! grep -Fxq "CMAKE_CACHEFILE_DIR:INTERNAL=$(realpath "$build")" "$build/CMakeCache.txt"; then
  echo 'Relocated CMake cache. Set HERMES_BUILD_DIR to a fresh sibling directory.' >&2
  exit 1
fi
cmake -S "$source_dir" -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DHERMES_ENABLE_TEST_SUITE=OFF -DHERMES_ENABLE_NAPI=OFF \
  -DHERMES_ENABLE_DEBUGGER=OFF -DHERMES_ENABLE_INTL=OFF \
  -DHERMES_ENABLE_CORE_EXTENSIONS=OFF -DHERMES_ENABLE_CONTRIB_EXTENSIONS=OFF
cmake --build "$build" --target hermesvmlean_a hermesvm_a compileJS hermesc jsi -j "${JOBS:-2}"
