#!/bin/bash
cd /e/qq-bridge || exit 1
for d in state/voices/*/; do
  n=$(basename "$d")
  echo "--- $n"
  ls -la "$d" | awk 'NR>3 {print "    "$5" B  "$9}'
done
