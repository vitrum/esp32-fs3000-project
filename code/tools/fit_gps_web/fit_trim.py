"""Trim FIT records while preserving their raw sensor and developer fields."""

from __future__ import annotations

from datetime import datetime
import math
import struct

import fitdecode

if __package__:
    from .fit_wind_merge import _frames, _timestamp
    from .merge import FIT_EPOCH, crc, inspect_fit, number
else:
    from fit_wind_merge import _frames, _timestamp
    from merge import FIT_EPOCH, crc, inspect_fit, number


def inspect_timeline(raw: bytes) -> dict:
    summary = inspect_fit(raw)
    times = []
    for frame in _frames(raw):
        if isinstance(frame, fitdecode.FitDataMessage) and frame.global_mesg_num == 20:
            time = int(_timestamp(frame).timestamp())
            if not times or time != times[-1]:
                times.append(time)
    return {**summary, "times": times}


def _encoded_message(global_number: int, fields: list[tuple[int, int, int]], payload: bytes) -> bytes:
    return (bytes([0x4f, 0, 0]) + struct.pack("<H", global_number)
            + bytes([len(fields)]) + bytes(part for field in fields for part in field)
            + bytes([15]) + payload)


def _timer_plan(events: list[tuple[int, str]], start: int, end: int):
    states = {"start": True, "stop": False, "stop_all": False,
              "stop_disable": False, "stop_disable_all": False}
    state = None
    for time, kind in events:
        if time > start:
            break
        state = states[kind]
    if state is None:
        return None, []
    planned = [(start, 0)] if state else []
    active_start = start if state else None
    active_seconds = 0
    for time, kind in events:
        if not start < time <= end:
            continue
        next_state = states[kind]
        if next_state == state:
            continue
        planned.append((time, 0 if next_state else 4))
        if next_state:
            active_start = time
        else:
            active_seconds += time - active_start
            active_start = None
        state = next_state
    if state:
        active_seconds += end - active_start
        planned.append((end, 4))
    return active_seconds * 1000, planned


def trim_fit(raw: bytes, start: object, end: object) -> tuple[bytes, dict]:
    summary = inspect_fit(raw)
    start = number(start, "Start time")
    end = number(end, "End time")
    if not start.is_integer() or not end.is_integer():
        raise ValueError("Start and end must be whole UTC seconds")
    if start > end or start < summary["start"] or end > summary["end"]:
        raise ValueError("Start and end must be ordered within the FIT record timeline")

    selected = []
    events = []
    invalid_timer = False
    sports = set()
    file_ids = 0
    for frame in _frames(raw):
        if not isinstance(frame, fitdecode.FitDataMessage):
            continue
        if frame.global_mesg_num == 0:
            file_ids += 1
            if file_ids > 1 or frame.get_value("type", fallback=None) != "activity":
                raise ValueError("FIT must contain at most one activity file ID")
        elif frame.global_mesg_num == 20:
            time = int(_timestamp(frame).timestamp())
            if start <= time <= end:
                distance = frame.get_value("distance", fallback=None)
                if isinstance(distance, bool) or not isinstance(distance, (int, float)):
                    distance = None
                elif not math.isfinite(distance) or distance < 0:
                    distance = None
                selected.append((time, distance))
        elif frame.global_mesg_num == 21 and frame.get_value("event", fallback=None) == "timer":
            timestamp = frame.get_value("timestamp", fallback=None)
            kind = frame.get_value("event_type", fallback=None)
            group = frame.get_value("event_group", fallback=None)
            if (not isinstance(timestamp, datetime) or timestamp.tzinfo is None
                    or kind not in ("start", "stop", "stop_all", "stop_disable", "stop_disable_all")
                    or group not in (None, 0)):
                invalid_timer = True
            else:
                events.append((int(timestamp.timestamp()), kind))
        elif frame.global_mesg_num == 18:
            sport = next((field.raw_value for field in frame.fields
                          if field.name == "sport" and not getattr(field.field_def, "is_dev", False)), None)
            if isinstance(sport, int) and not isinstance(sport, bool) and 0 <= sport < 255:
                sports.add(sport)
    if not selected:
        raise ValueError("The selected time range contains no FIT records")
    first, last = selected[0][0], selected[-1][0]
    elapsed = (last - first) * 1000
    if elapsed >= 0xffffffff:
        raise ValueError("Selected duration exceeds the FIT summary limit")
    if any(b[0] < a[0] for a, b in zip(events, events[1:])):
        invalid_timer = True
    timer, planned = (None, []) if invalid_timer else _timer_plan(events, first, last)
    distances = [distance for _, distance in selected]
    distance = None
    if all(value is not None for value in distances) and all(
            b >= a for a, b in zip(distances, distances[1:])):
        distance = round((distances[-1] - distances[0]) * 100)
        if distance >= 0xffffffff:
            distance = None

    output = bytearray()
    if not file_ids:
        output.extend(_encoded_message(0, [(0, 1, 0), (1, 2, 0x84)],
                                       struct.pack("<BH", 4, 255)))
    definitions = {}
    record_has_timestamp = {}
    timer_index = 0

    def emit_timer(time: int, event_type: int):
        output.extend(_encoded_message(21, [(253, 4, 0x86), (0, 1, 0), (1, 1, 0)],
                                       struct.pack("<IBB", int(time - FIT_EPOCH), 0, event_type)))
        if 15 in definitions:
            output.extend(definitions[15])

    for frame in _frames(raw):
        if isinstance(frame, fitdecode.FitDefinitionMessage):
            chunk = frame.chunk.bytes
            local = frame.local_mesg_num
            if frame.global_mesg_num == 20:
                has_timestamp = any(field.def_num == 253 for field in frame.field_defs)
                record_has_timestamp[local] = has_timestamp
                if not has_timestamp:
                    if len(frame.field_defs) == 255:
                        raise ValueError("FIT record definition has no room for an explicit timestamp")
                    field_end = 6 + len(frame.field_defs) * 3
                    chunk = (chunk[:5] + bytes([len(frame.field_defs) + 1])
                             + chunk[6:field_end] + bytes([253, 4, 0x86]) + chunk[field_end:])
            definitions[local] = chunk
            output.extend(chunk)
        elif isinstance(frame, fitdecode.FitDataMessage):
            local = frame.local_mesg_num
            if frame.global_mesg_num == 20:
                time = int(_timestamp(frame).timestamp())
                if not start <= time <= end:
                    continue
                while (timer_index < len(planned)
                       and (planned[timer_index][0] < time
                            or (planned[timer_index][0] == time and planned[timer_index][1] == 0))):
                    emit_timer(*planned[timer_index])
                    timer_index += 1
                chunk = frame.chunk.bytes
                output.append(local)
                if not record_has_timestamp[local]:
                    normal_size = sum(field.size for field in frame.def_mesg.field_defs)
                    output.extend(chunk[1:1 + normal_size])
                    output.extend(struct.pack(frame.def_mesg.endian + "I", int(time - FIT_EPOCH)))
                    output.extend(chunk[1 + normal_size:])
                elif chunk[0] & 0x80:
                    raise ValueError("Unsupported compressed record with explicit timestamp")
                else:
                    output.extend(chunk[1:])
            elif frame.global_mesg_num in (0, 49, 206, 207):
                if frame.chunk.bytes[0] & 0x80:
                    raise ValueError("Unsupported compressed FIT metadata")
                output.extend(frame.chunk.bytes)
    while timer_index < len(planned):
        emit_timer(*planned[timer_index])
        timer_index += 1

    fit_start, fit_end = int(first - FIT_EPOCH), int(last - FIT_EPOCH)
    timer_value = 0xffffffff if timer is None else timer
    distance_value = 0xffffffff if distance is None else distance
    sport = next(iter(sports)) if len(sports) == 1 else 0xff
    common = [(253, 4, 0x86), (0, 1, 0), (1, 1, 0), (2, 4, 0x86),
              (7, 4, 0x86), (8, 4, 0x86), (9, 4, 0x86)]
    for global_number, event, sport_field in ((19, 9, 25), (18, 8, 5)):
        fields = common + [(sport_field, 1, 0), (254, 2, 0x84)]
        payload = struct.pack("<IBBIIIIB", fit_end, event, 1, fit_start, elapsed,
                              timer_value, distance_value, sport) + struct.pack("<H", 0)
        if global_number == 18:
            fields += [(25, 2, 0x84), (26, 2, 0x84)]
            payload += struct.pack("<HH", 0, 1)
        output.extend(_encoded_message(global_number, fields, payload))
    output.extend(_encoded_message(34, [(253, 4, 0x86), (0, 4, 0x86), (1, 2, 0x84),
                                        (2, 1, 0), (3, 1, 0), (4, 1, 0)],
                                   struct.pack("<IIHBBB", fit_end, timer_value, 1, 0, 26, 1)))
    header = bytearray(raw[:raw[0]])
    struct.pack_into("<I", header, 4, len(output))
    if len(header) == 14:
        struct.pack_into("<H", header, 12, crc(header[:12]))
    result = header + output
    result.extend(struct.pack("<H", crc(result)))
    inspect_fit(bytes(result))
    return bytes(result), {"records": len(selected), "start": first, "end": last,
                           "timer_known": timer is not None, "distance_known": distance is not None}
