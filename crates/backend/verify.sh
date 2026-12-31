#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ -x "$PWD/target/tools/cargo/bin/cargo" ]; then
  export CARGO_HOME="$PWD/target/tools/cargo"
  export RUSTUP_HOME="$PWD/target/tools/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
cargo fmt --all --check
cargo clippy --release --all-targets --locked -- -D warnings
cargo test --release --locked
cargo build --release --locked
python3 -I -B smoke.py
