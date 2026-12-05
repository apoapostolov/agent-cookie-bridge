#!/bin/sh
set -eu

sidecar="native-host-launch.cfg"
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
