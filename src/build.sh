#!/bin/sh
# Builds js/reader.wasm from reader.c. Needs zig's C compiler:  pip install ziglang
# usage: PYTHON=path/to/python sh src/build.sh   (from the web folder)
"${PYTHON:-python}" -m ziglang cc -target wasm32-freestanding -mcpu=generic+simd128+bulk_memory -O3 -ffp-contract=off \
  -nostdlib -Wl,--no-entry -Wl,--export=__heap_base -Wl,--initial-memory=1048576 -Wl,-z,stack-size=65536 \
  -o js/reader.wasm src/reader.c && ls -l js/reader.wasm
