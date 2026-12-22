#!/bin/sh
# Claude Session Manager state hook. Installed only when the owner runs
# "安装精确状态钩子"; the installer copies this file to
# ~/.claude/session-manager-cache/csm-hook.sh and adds one entry per event to
# ~/.claude/settings.json.
#
# Claude Code runs it with the hook input (one JSON object) on stdin. It writes
#   ~/.claude/session-manager-cache/status/<session_id>.json
#   {"state":"working|waiting|blocked","at":<epoch ms>,"event":"…","message":"…"}
# and removes that file on SessionEnd.
#
# Rules: always exit 0, print nothing, no network, no waiting. A hook that
# fails or prints can disturb the session it runs in. `at` has one-second
# resolution (POSIX date); src/hookState.ts refines it with the file mtime.
#
# Field extraction is done by one sed call: string values only, any key order,
# any whitespace, first occurrence of each key (the common fields come first in
# Claude Code's hook input, before nested tool_input / tool_response objects).
# The regular expressions use no {n,m} counts on purpose: macOS sed needs about
# 6 ms more per call to compile them. Values are cut to 200 units with the
# s///200 form instead (a unit is one byte or one JSON escape, so a cut never
# splits an escape and the text can be copied into the output as it is).

exec >/dev/null 2>&1
LC_ALL=C
PATH="/usr/bin:/bin:$PATH"   # system head/sed/date/mv first, not wrappers from the user's PATH
export LC_ALL PATH
umask 077
[ -n "$HOME" ] || exit 0
[ -t 0 ] && exit 0

# The echo gives the input a final newline: without one, sed prints the fields
# below with no line breaks between them.
out=$({ head -c 65536; echo; } | sed -E -n '
:a
$!{
N
ba
}
s/\n/ /g
h
/"session_id"[[:space:]]*:[[:space:]]*"[^"\\]*"/!s/.*//
s/"session_id"[[:space:]]*:[[:space:]]*"([^"\\]*)".*/\
\1/
s/.*\n//
p
g
/"hook_event_name"[[:space:]]*:[[:space:]]*"[^"\\]*"/!s/.*//
s/"hook_event_name"[[:space:]]*:[[:space:]]*"([^"\\]*)".*/\
\1/
s/.*\n//
p
g
/"notification_type"[[:space:]]*:[[:space:]]*"[^"\\]*"/!s/.*//
s/"notification_type"[[:space:]]*:[[:space:]]*"([^"\\]*)".*/\
\1/
s/.*\n//
p
g
/"tool_name"[[:space:]]*:[[:space:]]*"[^"\\]*"/!s/.*//
s/"tool_name"[[:space:]]*:[[:space:]]*"([^"\\]*)".*/\
\1/
s/.*\n//
s/\\u[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]|\\.|[^\\]/&\
/200
s/\n.*//
p
g
/"message"[[:space:]]*:[[:space:]]*"(\\.|[^"\\])*"/!s/.*//
s/"message"[[:space:]]*:[[:space:]]*"((\\.|[^"\\])*)".*/\
\1/
s/.*\n//
s/\\u[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]|\\.|[^\\]/&\
/200
s/\n.*//
p
s/.*/./
p
')

nl='
'
sid=${out%%"$nl"*}; out=${out#*"$nl"}
ev=${out%%"$nl"*}; out=${out#*"$nl"}
ntype=${out%%"$nl"*}; out=${out#*"$nl"}
tool=${out%%"$nl"*}; out=${out#*"$nl"}
msg=${out%%"$nl"*}

# session_id must look like a UUID: ^[0-9a-fA-F-]{36}$ (it becomes a file name)
[ "${#sid}" -eq 36 ] || exit 0
case "$sid" in *[!0-9a-fA-F-]*) exit 0 ;; esac

dir="$HOME/.claude/session-manager-cache/status"
file="$dir/$sid.json"

case "$ev" in
  UserPromptSubmit|PostToolUse)
    state=working; msg= ;;
  PermissionRequest)
    state=blocked; msg=$tool ;;
  Stop|StopFailure)
    state=waiting; msg= ;;
  SessionEnd)
    rm -f "$file"; exit 0 ;;
  Notification)
    case "$ntype" in
      permission_prompt|elicitation_dialog|elicitation_url_dialog) state=blocked ;;
      idle_prompt) state=waiting ;;
      '')
        # Versions without notification_type: judge by the message text.
        case "$msg" in
          *[Pp]ermission*) state=blocked ;;
          *"waiting for your input"*|*[Ii]dle*) state=waiting ;;
          *) exit 0 ;;
        esac ;;
      *) exit 0 ;;
    esac ;;
  *) exit 0 ;;
esac

# PostToolUse fires after every tool call: skip the write when nothing changes.
if [ "$ev" = PostToolUse ] && [ -f "$file" ]; then
  cur=
  IFS= read -r cur < "$file"
  case "$cur" in *'"state":"working"'*) exit 0 ;; esac
fi

[ -d "$dir" ] || mkdir -p "$dir" || exit 0
now=$(TZ=UTC0 date +%s)   # epoch seconds do not depend on the zone; UTC0 skips loading zone data
case "$now" in ''|*[!0-9]*) exit 0 ;; esac
tmp="$dir/.$sid.$$.tmp"
if printf '{"state":"%s","at":%s000,"event":"%s","message":"%s"}\n' "$state" "$now" "$ev" "$msg" > "$tmp"; then
  mv -f "$tmp" "$file" || rm -f "$tmp"
else
  rm -f "$tmp"
fi
exit 0
