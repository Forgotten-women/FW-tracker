#!/bin/bash
# Office Tracker - macOS Active Window & Application Detection
# Queries System Events via osascript and falls back to LaunchServices lsappinfo (zero TCC needed).

RESULT=$(osascript 2>/dev/null <<'EOF'
global frontApp, frontAppName, windowTitle
set windowTitle to ""
try
  tell application "System Events"
    set frontApp to first application process whose frontmost is true
    set frontAppName to name of frontApp
    tell process frontAppName
      if exists (1st window whose value of attribute "AXMain" is true) then
        set windowTitle to value of attribute "AXTitle" of (1st window whose value of attribute "AXMain" is true)
      end if
    end tell
  end tell
  return "{\"process\":\"" & frontAppName & "\",\"title\":\"" & windowTitle & "\"}"
on error
  return ""
end try
EOF
)

if [ -n "$RESULT" ]; then
  echo "$RESULT"
  exit 0
fi

ASN=$(/usr/bin/lsappinfo front 2>/dev/null)
if [ -n "$ASN" ] && [ "$ASN" != "-" ]; then
  APP_NAME=$(/usr/bin/lsappinfo info -only LSDisplayName "$ASN" 2>/dev/null | sed -n 's/.*"LSDisplayName"="\([^"]*\)".*/\1/p')
  if [ -n "$APP_NAME" ]; then
    echo "{\"process\":\"$APP_NAME\",\"title\":\"\"}"
    exit 0
  fi
fi

echo "{\"process\":\"unknown\",\"title\":\"\"}"
