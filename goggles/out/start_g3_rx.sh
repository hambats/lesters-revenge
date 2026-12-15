#!/system/bin/sh
# Start g3_fpv_rx on Plane 4 while keeping dji_glasses (+ omc_keys 5D stick) alive behind gta5_ui_hide.so
D=/data/local/tmp/gta5_fpv_rx
LOG=$D/g3_fpv_rx.log
PORT="${1:-5820}"
first_pid() { set -- $(pidof "$1" 2>/dev/null); echo "$1"; }

{
  echo "=== $(date +%T) gta5_fpv_rx start (port $PORT) ==="
  killall g3_fpv_rx 2>/dev/null
  rm -f /tmp/gta5_gui_hide.lock

  # OP-TEE hung_task panic guard: NEVER stop dji_glasses when uptime < 20s
  while :; do
    UP=; read UP _ < /proc/uptime 2>/dev/null
    UP=${UP%%.*}
    case "$UP" in ''|*[!0-9]*) UP=0;; esac
    PG=$(first_pid dji_glasses)
    if [ "$UP" -ge 20 ]; then
      if [ -n "$PG" ] && [ -r "/proc/$PG/stat" ]; then
        set -- $(cat "/proc/$PG/stat" 2>/dev/null)
        ST=${22:-0}
        AGE=$(( UP - ST / 100 ))
        [ "$AGE" -ge 15 ] && break
      else
        break
      fi
    fi
    sleep 1
  done

  if [ -n "$(pidof dji_arhome 2>/dev/null)" ]; then
    runcon u:r:init:s0 /system/bin/setprop ctl.stop dji_arhome
    i=0
    while [ $i -lt 30 ] && [ -n "$(pidof dji_arhome 2>/dev/null)" ]; do
      sleep 0.1
      i=$((i+1))
    done
  fi

  PG=$(first_pid dji_glasses)
  if [ -n "$PG" ] && ! grep -q gta5_ui_hide /proc/"$PG"/maps 2>/dev/null; then
    tr '\0' '\n' < /proc/"$PG"/environ | grep -v '^LD_PRELOAD=' > "$D/glasses.env"
    runcon u:r:init:s0 /system/bin/setprop ctl.stop dji_glasses; sleep 1
    kill $(pidof dji_glasses 2>/dev/null) 2>/dev/null; sleep 1
    (cd / && exec env -i $(cat "$D/glasses.env") LD_PRELOAD="$D/gta5_ui_hide.so" \
      runcon u:r:dji_services:s0 setsid /system/bin/dji_glasses -g -f </dev/null >/dev/null 2>&1) &
    sleep 1
    i=0
    while [ $i -lt 20 ]; do
      grep -qE "DSI2DSI\(on:[1-9]" /proc/display/status 2>/dev/null && break
      sleep 0.5
      i=$((i+1))
    done
    sleep 1.2
    for p in $(pidof dji_glasses 2>/dev/null); do echo -1000 > /proc/"$p"/oom_score_adj 2>/dev/null; done
  fi

  if [ -n "$(pidof dji_arhome 2>/dev/null)" ]; then
    runcon u:r:init:s0 /system/bin/setprop ctl.stop dji_arhome
    i=0
    while [ $i -lt 30 ] && [ -n "$(pidof dji_arhome 2>/dev/null)" ]; do
      sleep 0.1
      i=$((i+1))
    done
  fi

  PA=$(first_pid dji_gfsk_agent)
  if [ -z "$PA" ] || ! grep -q g3hook /proc/"$PA"/maps 2>/dev/null; then
    runcon u:r:init:s0 /system/bin/setprop ctl.stop dji_gfsk_agent; sleep 1
    kill $(pidof dji_gfsk_agent 2>/dev/null) 2>/dev/null
    G3HOOK_LOG=/dev/null LD_PRELOAD="$D/g3hook.so" setsid /system/bin/dji_gfsk_agent </dev/null >/dev/null 2>&1 &
    sleep 0.8
  fi

  "$D/g3_fpv_rx" --listen "$PORT"
  echo "g3_fpv_rx exited ($?)"
  "$D/g3_fpv_rx" --reset >/dev/null 2>&1 || true

  rm -f /tmp/gta5_gui_hide.lock
  for p in $(pidof dji_glasses 2>/dev/null); do
    grep -q gta5_ui_hide /proc/"$p"/maps 2>/dev/null && kill "$p" 2>/dev/null
  done
  for p in $(pidof dji_gfsk_agent 2>/dev/null); do
    grep -q g3hook /proc/"$p"/maps 2>/dev/null && kill "$p" 2>/dev/null
  done
  sleep 1
  runcon u:r:init:s0 /system/bin/setprop ctl.start dji_glasses
  runcon u:r:init:s0 /system/bin/setprop ctl.start dji_arhome
  runcon u:r:init:s0 /system/bin/setprop ctl.start dji_gfsk_agent
  echo "=== $(date +%T) gta5_fpv_rx clean exit ==="
} >> "$LOG" 2>&1
