#!/system/bin/sh
killall g3_fpv_rx 2>/dev/null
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
