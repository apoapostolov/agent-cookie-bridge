#!/bin/sh
set -eu

launcher=$0
while [ -L "$launcher" ]; do
  target=$(readlink "$launcher" 2>/dev/null || true)
  [ -n "$target" ] || break
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$(dirname -- "$launcher")/$target ;;
  esac
done
launcher_dir=$(CDPATH= cd -- "$(dirname -- "$launcher")" && pwd -P)
sidecar="$launcher_dir/native-host-launch.cfg"
node=""
host_script=""

while IFS= read -r line || [ -n "$line" ]; do
  line=${line%"$(printf '\r')"}
  case "$line" in
    node=*) node=${line#node=} ;;
    hostScript=*) host_script=${line#hostScript=} ;;
  esac
done < "$sidecar"

if [ -z "$node" ] || [ -z "$host_script" ]; then
  echo "native host launcher needs node and hostScript in $sidecar" >&2
  exit 1
fi

exec "$node" "$host_script" "$@"
