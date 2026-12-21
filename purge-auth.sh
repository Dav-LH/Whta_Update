#!/bin/bash
# Health check + LID/tctoken purge for DazBot13
# DazBot13 has built-in DEAF + WATCHDOG — this script only handles:
#   1. Bot not running at all (systemd failed / stopped)
#   2. Bot running but zero activity for 15 min (belt-and-suspenders)
#   3. LID/tctoken file purge
# ROLLBACK: replace this file with purge-auth.sh.bak

AUTH_DIR="/opt/davidbot/auth_info_baileys"
MAX_LID=5000
MAX_TCTOKEN=200

lid_count=$(find "$AUTH_DIR" -maxdepth 1 -name 'lid-*' | wc -l)
tc_count=$(find "$AUTH_DIR" -maxdepth 1 -name 'tctoken-*' | wc -l)
total=$(ls "$AUTH_DIR" | wc -l)

echo "[PURGE] $(date '+%Y-%m-%d %H:%M:%S') lid=$lid_count tctoken=$tc_count total=$total"

# Health check — compatible DazBot13 (no WS-RAW logs)
bot_pid=$(systemctl show davidbot -p MainPID --value 2>/dev/null)
if [ "$bot_pid" -gt 0 ] 2>/dev/null; then
    # Count any meaningful log activity (messages, statuses, commands, watchdog)
    activity=$(journalctl -u davidbot --since "15 minutes ago" --no-pager 2>/dev/null \
        | grep -cE 'DEBUG-UPSERT|DEBUG-STATUS|DEBUG-CMD|WATCHDOG|DEAF|VV-CAPTURE|Connected')
    uptime=$(ps -o etimes= -p "$bot_pid" 2>/dev/null | tr -d ' ')
    echo "[HEALTH] pid=$bot_pid uptime=${uptime}s activity_15min=$activity"

    if [ "$activity" -eq 0 ] && [ "${uptime:-0}" -gt 900 ]; then
        echo "[HEALTH] ⚠ BOT SILENT — 0 activity in 15min (uptime ${uptime}s), restarting..."
        systemctl restart davidbot
        sleep 5
        new_pid=$(systemctl show davidbot -p MainPID --value 2>/dev/null)
        echo "[HEALTH] Restarted: new pid=$new_pid"
    else
        echo "[HEALTH] ✓ Bot OK"
    fi
else
    echo "[HEALTH] ⚠ Bot not running, starting..."
    systemctl start davidbot
    sleep 5
    new_pid=$(systemctl show davidbot -p MainPID --value 2>/dev/null)
    echo "[HEALTH] Started: pid=$new_pid"
fi

# Purge LID mappings
if [ "$lid_count" -gt "$MAX_LID" ]; then
    find "$AUTH_DIR" -maxdepth 1 -name 'lid-*' -printf '%T@ %p\n' | sort -n | head -n -2000 | awk '{print $2}' | xargs rm -f
    new_count=$(find "$AUTH_DIR" -maxdepth 1 -name 'lid-*' | wc -l)
    echo "[PURGE] lid: $lid_count -> $new_count"
fi

# Purge tctokens
if [ "$tc_count" -gt "$MAX_TCTOKEN" ]; then
    find "$AUTH_DIR" -maxdepth 1 -name 'tctoken-*' -printf '%T@ %p\n' | sort -n | head -n -100 | awk '{print $2}' | xargs rm -f
    new_count=$(find "$AUTH_DIR" -maxdepth 1 -name 'tctoken-*' | wc -l)
    echo "[PURGE] tctoken: $tc_count -> $new_count"
fi

total_after=$(ls "$AUTH_DIR" | wc -l)
echo "[PURGE] Done. Total files: $total_after"
echo "---"
