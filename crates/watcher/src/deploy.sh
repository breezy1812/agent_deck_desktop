# Preamble for bash -s. D and live are set by bundle.rs.
umask 077
reject() { echo "Unsafe watcher directory: $1" >&2; exit 1; }
# ~/.cache itself may be a link to another disk. Everything below it must be real.
cache=$(realpath -m -- "$HOME/.cache") || exit 1
installed=$(realpath -m -- "$live") || exit 1
root=$(realpath -m -- "$D") || exit 1
# Compare the resolved path against its intended spelling before creating anything.
[ "$root" = "$cache/${D#"$HOME"/.cache/}" ] || reject "$D"
case "$root/" in "$installed/"*) reject "$D";; esac
case "$installed/" in "$root/"*) reject "$D";; esac
for dir in "$D/static" "$D/run"; do
    [ ! -L "$dir" ] || reject "$dir"
done
mkdir -p -- "$D/static" "$D/run" || exit 1
# desktop.sh opens its own PID, log and token files under run.
for file in "$D"/run/*; do
    [ ! -L "$file" ] || reject "$file"
done
stage=$(mktemp -d "$D/.deploy.XXXXXXXX") || exit 1
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/static" || exit 1
