#!/usr/bin/python3
"""Read attendance.42lyon.fr and print hours plus the next badge deadline.

Uses the Chrome session already stored for this user. Prints one JSON object
on stdout and never prints the session cookie.
"""

import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

PARIS = ZoneInfo("Europe/Paris")
HOUR_MS = 60 * 60 * 1000
WORKDAY_MS = 7 * HOUR_MS
COOKIE_DB = os.path.expanduser("~/.config/google-chrome/Default/Cookies")
ATTENDANCE_URL = "https://attendance.42lyon.fr/me/__data.json"


def fail(message):
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    raise SystemExit(0)


def chrome_key():
    import secretstorage

    connection = secretstorage.dbus_init()
    collection = secretstorage.get_default_collection(connection)
    for item in collection.get_all_items():
        attrs = item.get_attributes()
        if attrs.get("application") == "chrome" and attrs.get("xdg:schema") == "chrome_libsecret_os_crypt_password_v2":
            password = item.get_secret()
            return hashlib.pbkdf2_hmac("sha1", password, b"saltysalt", 1, 16)
    return None


def decrypt_cookie(blob, key):
    if not blob or not blob.startswith(b"v11"):
        return None
    decryptor = Cipher(algorithms.AES(key), modes.CBC(b" " * 16)).decryptor()
    plain = decryptor.update(blob[3:]) + decryptor.finalize()
    pad = plain[-1]
    if not (1 <= pad <= 16 and plain.endswith(bytes([pad]) * pad)):
        return None
    plain = plain[:-pad]
    return plain[32:] if len(plain) > 32 else plain


def session_cookie(key):
    tmp = tempfile.mkdtemp(prefix="attendance-cookies-")
    try:
        for suffix in ("", "-wal", "-shm"):
            source = COOKIE_DB + suffix
            if os.path.exists(source):
                shutil.copy(source, os.path.join(tmp, "Cookies" + suffix))
        connection = sqlite3.connect(os.path.join(tmp, "Cookies"))
        row = connection.execute(
            "SELECT encrypted_value FROM cookies WHERE host_key=? AND name=?",
            ("attendance.42lyon.fr", "attendance-session"),
        ).fetchone()
        connection.close()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if not row:
        return None
    value = decrypt_cookie(row[0], key)
    if not value:
        return None
    try:
        return value.decode()
    except UnicodeDecodeError:
        return None


def fetch_page(cookie):
    request = urllib.request.Request(
        ATTENDANCE_URL,
        headers={
            "Cookie": f"attendance-session={cookie}",
            "Accept": "application/json",
            "User-Agent": "gnome-attendance-extension",
        },
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        if response.geturl().rstrip("/").endswith("/login"):
            return None
        payload = json.loads(response.read().decode())
    if payload.get("type") == "redirect":
        return None
    return payload


def decode_devalue(values):
    decoded = {}

    def read(index):
        if not isinstance(index, int):
            return index
        if index < 0:
            return None
        if index in decoded:
            return decoded[index]
        value = values[index]
        if value is None or not isinstance(value, (dict, list)):
            decoded[index] = value
            return value
        if isinstance(value, dict):
            obj = {}
            decoded[index] = obj
            for key, ref in value.items():
                obj[key] = read(ref)
            return obj
        if not value or not isinstance(value[0], str):
            array = [None] * len(value)
            decoded[index] = array
            for position, item in enumerate(value):
                if item != -2:
                    array[position] = read(item)
            return array
        kind, *fields = value
        if kind == "Date":
            decoded[index] = fields[0]
            return fields[0]
        if kind == "null":
            obj = {}
            decoded[index] = obj
            for position in range(0, len(fields), 2):
                obj[fields[position]] = read(fields[position + 1])
            return obj
        resolved = [read(field) if isinstance(field, int) else field for field in fields]
        obj = {"__type": kind, "fields": resolved}
        decoded[index] = obj
        return obj

    return read(0)


def parse_dt(value):
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, (int, float)):
        seconds = value / 1000 if value > 10_000_000_000 else value
        return datetime.fromtimestamp(seconds, timezone.utc)
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=PARIS)
    return parsed


def as_date(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.astimezone(PARIS).date()
    if isinstance(value, str) and len(value) >= 10 and value[4] == "-" and "T" not in value[:11]:
        try:
            return datetime.fromisoformat(value[:10]).date()
        except ValueError:
            return None
    parsed = parse_dt(value)
    return parsed.astimezone(PARIS).date() if parsed else None


def ms(value):
    parsed = parse_dt(value)
    return int(parsed.timestamp() * 1000) if parsed else None


def clip(start, end, bound_start, bound_end):
    start = max(start, bound_start)
    end = min(end, bound_end)
    if end <= start:
        return None
    return (start, end)


def subtract_ranges(ranges, blockers):
    parts = [(start, end) for start, end in ranges if end > start]
    for block_start, block_end in blockers:
        nxt = []
        for start, end in parts:
            if block_end <= start or block_start >= end:
                nxt.append((start, end))
                continue
            if start < block_start:
                nxt.append((start, min(block_start, end)))
            if block_end < end:
                nxt.append((max(block_end, start), end))
        parts = [(start, end) for start, end in nxt if end > start]
    return parts


def range_length(ranges):
    return sum(end - start for start, end in ranges)


def month_days(year, month_index):
    start = datetime(year, month_index + 1, 1).date()
    if month_index == 11:
        end = datetime(year + 1, 1, 1).date()
    else:
        end = datetime(year, month_index + 2, 1).date()
    day = start
    while day < end:
        yield day
        day += timedelta(days=1)


def day_bounds(day):
    start = datetime(day.year, day.month, day.day, tzinfo=PARIS)
    end = start + timedelta(days=1)
    return int(start.timestamp() * 1000), int(end.timestamp() * 1000) - 1


def spans_between(items, bound_start, bound_end, end_key="endAt"):
    spans = []
    for item in items or []:
        start = ms(item.get("beginAt"))
        end = ms(item.get(end_key))
        if start is None or end is None:
            continue
        clipped = clip(start, end, bound_start, bound_end)
        if clipped:
            spans.append(clipped)
    return spans


def closure_day(day, closures):
    start = datetime(day.year, day.month, day.day, 8, tzinfo=PARIS)
    end = datetime(day.year, day.month, day.day, 20, tzinfo=PARIS)
    covered = spans_between(
        closures,
        int(start.timestamp() * 1000),
        int(end.timestamp() * 1000),
    )
    return range_length(covered) >= WORKDAY_MS


def day_attendance_ms(day, presences, locations, closures, max_ping, count_locations):
    bound_start, bound_end = day_bounds(day)
    closure_spans = spans_between(closures, bound_start, bound_end)
    saved = []
    blockers = list(closure_spans)
    for presence in presences or []:
        begin = ms(presence.get("beginAt"))
        saved_at = ms(presence.get("savedAt"))
        end_at = ms(presence.get("endAt"))
        if begin is None or saved_at is None:
            continue
        counted_end = end_at if end_at is not None else saved_at
        clipped = clip(begin, counted_end, bound_start, bound_end)
        if clipped:
            saved.append(clipped)
            blockers.append(clipped)
        if end_at is None and max_ping:
            pending = clip(saved_at, saved_at + max_ping, bound_start, bound_end)
            if pending:
                blockers.append(pending)
    on_site = subtract_ranges(saved, closure_spans)
    total = range_length(on_site)
    if count_locations:
        location_spans = spans_between(locations, bound_start, bound_end)
        total += range_length(subtract_ranges(location_spans, blockers))
    return total


def remunerated(day, bounds):
    if not bounds:
        return True
    return bounds[0] <= day <= bounds[1]


def compile_stats(calendar, calendar_user, history, max_ping, bounds):
    year = calendar["year"]
    month_index = calendar["monthIndex"]
    workdays = {as_date(day) for day in calendar.get("workdays") or []}
    workdays.discard(None)
    location_days = {as_date(day) for day in calendar.get("withLocationsDays") or []}
    presences = history.get("presences") or []
    locations = history.get("locations") or []
    closures = history.get("closures") or []
    absences = history.get("absences") or []
    absence_days = set()
    for absence in absences:
        start = as_date(absence.get("beginAt") or absence.get("startDate") or absence.get("date"))
        end = as_date(absence.get("endAt") or absence.get("endDate") or absence.get("date")) or start
        if not start:
            continue
        if end < start:
            start, end = end, start
        cursor = start
        while cursor <= end:
            absence_days.add(cursor)
            cursor += timedelta(days=1)

    done = 0
    base_workdays = 0
    remunerated_workdays = 0
    closure_workdays = 0
    user_workdays = 0
    excused_days = 0
    today = datetime.now(PARIS).date()
    today_ms = 0

    for day in month_days(year, month_index):
        is_workday = day in workdays
        is_closure = is_workday and closure_day(day, closures)
        is_excused = day in absence_days
        counted = day_attendance_ms(
            day,
            presences,
            locations,
            closures,
            max_ping,
            day in location_days,
        )
        if not is_excused:
            done += counted
        if day == today and not is_excused:
            today_ms = counted
        if not is_workday:
            continue
        base_workdays += 1
        if not remunerated(day, bounds):
            continue
        remunerated_workdays += 1
        if is_closure:
            closure_workdays += 1
        elif not is_excused:
            user_workdays += 1
        if is_excused:
            excused_days += 1

    capsules_ms = 0
    for capsule in (calendar_user or {}).get("capsules") or []:
        batch = capsule.get("batch") or {}
        value = batch.get("valueMs")
        if isinstance(value, (int, float)):
            capsules_ms += int(value)

    base_ms = remunerated_workdays * WORKDAY_MS
    excused_ms = (excused_days + closure_workdays) * WORKDAY_MS
    after_excused = max(0, base_ms - excused_ms)
    reduction_days = max(0, min(calendar.get("workdayReduction") or 0, base_workdays))
    open_workdays = base_workdays - closure_workdays
    ratio = 0 if open_workdays == 0 else user_workdays / open_workdays
    reduction_ms = reduction_days * WORKDAY_MS * ratio
    reduction_ms -= reduction_ms % HOUR_MS
    after_reduction = max(0, after_excused - reduction_ms)
    todo = max(0, after_reduction - capsules_ms)
    shown = max(0, min(done, todo)) if todo else 0
    percent = 100 if todo == 0 else int(shown / todo * 100)
    return {
        "doneMs": int(shown),
        "loggedMs": int(done),
        "todoMs": int(todo),
        "percent": percent,
        "todayMs": int(today_ms),
    }


def fmt_ms(value):
    if value is None or value < 0:
        return "—"
    seconds = int(value // 1000)
    hours = seconds // 3600
    minutes = (seconds % 3600) // 60
    return f"{hours:02d}:{minutes:02d}"


def fmt_clock(when):
    return when.astimezone(PARIS).strftime("%H:%M")


def fmt_remaining(expires, now):
    minutes = max(1, int((expires - now).total_seconds() + 59) // 60)
    hours, rest = divmod(minutes, 60)
    if hours <= 0:
        return f"{minutes} min"
    if rest == 0:
        return f"{hours} h"
    return f"{hours} h {rest:02d}"


def badge_state(user, presences):
    max_ping = user.get("maxPingInterval") or 0
    open_presences = [item for item in presences or [] if not item.get("endAt")]
    if not open_presences:
        return {"state": "none", "expiresAt": None, "badgeAt": None, "lastBadgeAt": None}
    presence = max(open_presences, key=lambda item: ms(item.get("beginAt")) or 0)
    saved_at = parse_dt(presence.get("savedAt"))
    if saved_at is None:
        return {"state": "none", "expiresAt": None, "badgeAt": None, "lastBadgeAt": None}
    ttl = max_ping
    for ping in presence.get("pings") or []:
        stamp = parse_dt(ping.get("timestamp"))
        if stamp and abs((stamp - saved_at).total_seconds()) < 1:
            ttl = ping.get("ttlMs") or max_ping
            break
    expires = saved_at + timedelta(milliseconds=ttl or 0)
    now = datetime.now(timezone.utc)
    return {
        "state": "active" if expires > now else "expired",
        "expiresAt": expires.isoformat(),
        "savedAt": saved_at.isoformat(),
        "badgeAt": fmt_remaining(expires, now) if expires > now else fmt_clock(expires),
        "lastBadgeAt": fmt_clock(saved_at),
    }


def main():
    if not os.path.exists(COOKIE_DB):
        fail("Pas de session Chrome pour attendance.")
    try:
        key = chrome_key()
    except Exception:
        fail("Trousseau Chrome indisponible.")
    if key is None:
        fail("Trousseau Chrome indisponible.")
    cookie = session_cookie(key)
    if not cookie:
        fail("Session attendance introuvable. Ouvre le site dans Chrome.")
    try:
        payload = fetch_page(cookie)
    except Exception:
        fail("Attendance injoignable.")
    if not payload:
        fail("Session attendance expirée. Reconnecte-toi dans Chrome.")

    page = None
    on_site = None
    for node in payload.get("nodes") or []:
        if node.get("type") != "data" or not isinstance(node.get("data"), list):
            continue
        decoded = decode_devalue(node["data"])
        if not isinstance(decoded, dict):
            continue
        if "history" in decoded and "calendar" in decoded:
            page = decoded
        if "onSite" in decoded:
            on_site = bool(decoded.get("onSite"))
    if not page:
        fail("Réponse attendance illisible.")

    user = page.get("user") or {}
    calendar = page.get("calendar") or {}
    history = page.get("history") or {}
    bounds = None
    year = calendar.get("year")
    month_index = calendar.get("monthIndex")
    if isinstance(year, int) and isinstance(month_index, int):
        month_start = datetime(year, month_index + 1, 1).date()
        month_end = (month_start.replace(day=28) + timedelta(days=10)).replace(day=1) - timedelta(days=1)
        for remuneration in user.get("remunerationUsers") or []:
            begin = as_date(remuneration.get("beginDate"))
            end = as_date(remuneration.get("endDate"))
            if begin and end and begin <= month_end and end >= month_start:
                bounds = (begin, end)
                break
        stats = compile_stats(calendar, page.get("calendarUser"), history, user.get("maxPingInterval") or 0, bounds)
    else:
        stats = {"doneMs": 0, "loggedMs": 0, "todoMs": 0, "percent": 0, "todayMs": 0}

    result = {
        "ok": True,
        "done": fmt_ms(stats["doneMs"]),
        "logged": fmt_ms(stats["loggedMs"]),
        "todo": fmt_ms(stats["todoMs"]),
        "percent": stats["percent"],
        "today": fmt_ms(stats["todayMs"]),
        "doneMs": stats["doneMs"],
        "todoMs": stats["todoMs"],
        "todayMs": stats["todayMs"],
        "onSite": on_site,
    }
    result.update(badge_state(user, history.get("presences")))
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
