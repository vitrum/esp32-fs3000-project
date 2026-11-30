"""Add GPS positions without re-encoding unrelated FIT fields."""

from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass
from datetime import datetime, timezone
import io
import math
import struct
import xml.etree.ElementTree as ET

import fitdecode

FIT_EPOCH = datetime(1989, 12, 31, tzinfo=timezone.utc).timestamp()
MAX_POINTS = 50000


def crc(data: bytes | bytearray) -> int:
    result = 0
    for byte in data:
        result ^= byte
        for _ in range(8):
            result = (result >> 1) ^ (0xA001 if result & 1 else 0)
    return result


def number(value: object, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (float, int)):
        raise ValueError(f"{label} must be a number")
    if not math.isfinite(value):
        raise ValueError(f"{label} must be finite")
    return float(value)


def utc_time(text: str) -> float:
    try:
        value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except (ValueError, TypeError) as error:
        raise ValueError("Time must be ISO 8601 with timezone, e.g. 2026-10-22T23:59:00Z") from error
    if value.tzinfo is None:
        raise ValueError("Time requires an explicit timezone (Z or +08:00)")
    return value.timestamp()


def validate_points(points: object) -> list[dict]:
    if not isinstance(points, list) or not 2 <= len(points) <= MAX_POINTS:
        raise ValueError(f"GPS needs 2 to {MAX_POINTS} timed points")
    result = []
    previous = -math.inf
    for point in points:
        if not isinstance(point, dict):
            raise ValueError("Each GPS point must be an object")
        time = number(point.get("time"), "GPS time")
        if not -62135596800 <= time <= 253402300799:
            raise ValueError("GPS time is outside the supported calendar range")
        lat = number(point.get("lat"), "Latitude")
        lon = number(point.get("lon"), "Longitude")
        segment = point.get("segment")
        if not isinstance(segment, int) or isinstance(segment, bool) or segment < 0:
            raise ValueError("GPS segment must be a nonnegative integer")
        if not -90 <= lat <= 90 or not -180 <= lon <= 180:
            raise ValueError("GPS coordinates are out of range")
        if time <= previous:
            raise ValueError("GPS times must be strictly increasing; duplicate/unordered points are not supported")
        previous = time
        result.append({"time": time, "lat": lat, "lon": lon, "segment": segment})
    return result


def parse_gpx(raw: bytes) -> list[dict]:
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise ValueError("GPX must use UTF-8 encoding") from error
    if "<!DOCTYPE" in text.upper() or "<!ENTITY" in text.upper() or "\0" in text:
        raise ValueError("GPX DTD/entities are not allowed")
    try:
        root = ET.fromstring(text)
    except ET.ParseError as error:
        raise ValueError(f"Invalid GPX XML: {error}") from error
    if root.tag.split("}")[-1] != "gpx":
        raise ValueError("Upload a GPX document")
    points = []
    for segment, element in enumerate(root.findall(".//{*}trkseg")):
        for point in element.findall("{*}trkpt"):
            text = point.findtext("{*}time")
            if not text:
                raise ValueError("Every GPX track point needs a time with timezone")
            try:
                lat, lon = float(point.attrib["lat"]), float(point.attrib["lon"])
            except (KeyError, ValueError) as error:
                raise ValueError("GPX point has missing/invalid coordinates") from error
            points.append({"time": utc_time(text), "lat": lat, "lon": lon, "segment": segment})
            if len(points) > MAX_POINTS:
                raise ValueError(f"GPX exceeds {MAX_POINTS} points")
    return validate_points(points)


def inspect_fit(raw: bytes) -> dict:
    if len(raw) < 14 or raw[0] not in (12, 14) or raw[8:12] != b".FIT":
        raise ValueError("Invalid FIT header")
    header_size = raw[0]
    if len(raw) != header_size + struct.unpack_from("<I", raw, 4)[0] + 2:
        raise ValueError("FIT length mismatch; upload one complete FIT, not concatenated files")
    if header_size == 14 and crc(raw[:12]) != struct.unpack_from("<H", raw, 12)[0]:
        raise ValueError("Invalid FIT header CRC")
    if crc(raw[:-2]) != struct.unpack_from("<H", raw, len(raw) - 2)[0]:
        raise ValueError("Invalid FIT file CRC")
    times = []
    wind_fields = set()
    try:
        with fitdecode.FitReader(io.BytesIO(raw), check_crc=fitdecode.CrcCheck.RAISE,
                                 error_handling=fitdecode.ErrorHandling.RAISE) as reader:
            for message in reader:
                if not isinstance(message, fitdecode.FitDataMessage) or message.global_mesg_num != 20:
                    continue
                timestamp = message.get_value("timestamp", fallback=None)
                if not isinstance(timestamp, datetime) or timestamp.tzinfo is None:
                    raise ValueError("Every FIT record requires a valid UTC timestamp")
                times.append(timestamp.timestamp())
                if len(times) > 200000:
                    raise ValueError("FIT exceeds 200000 records")
                for field in message.fields:
                    if getattr(field.field_def, "is_dev", False):
                        wind_fields.add(str(field.name))
    except fitdecode.FitError as error:
        raise ValueError(f"Invalid FIT: {error}") from error
    if not times or any(b < a for a, b in zip(times, times[1:])):
        raise ValueError("FIT needs timestamped records in nondecreasing order")
    return {"start": times[0], "end": times[-1], "records": len(times),
            "developer_fields": sorted(wind_fields)}


@dataclass
class Definition:
    endian: str
    global_number: int
    fields: list[tuple[int, int, int]]
    developer: bytes

    @property
    def size(self) -> int:
        return sum(size for _, size, _ in self.fields) + sum(self.developer[1::3])

    def encode(self, local: int, fields: list[tuple[int, int, int]]) -> bytes:
        head = bytes([0x40 | local | (0x20 if self.developer else 0), 0,
                      int(self.endian == ">")])
        return (head + struct.pack(self.endian + "H", self.global_number)
                + bytes([len(fields)]) + bytes(x for field in fields for x in field)
                + (bytes([len(self.developer) // 3]) + self.developer if self.developer else b""))


def position(points: list[dict], times: list[float], time: float) -> tuple[float, float] | None:
    index = bisect_right(times, time) - 1
    if index < 0:
        return None
    left = points[index]
    if time == left["time"]:
        return left["lat"], left["lon"]
    if index == len(points) - 1:
        return None
    right = points[index + 1]
    if left["segment"] != right["segment"]:
        return None
    fraction = (time - left["time"]) / (right["time"] - left["time"])
    longitude_delta = (right["lon"] - left["lon"] + 180) % 360 - 180
    return (left["lat"] + fraction * (right["lat"] - left["lat"]),
            (left["lon"] + fraction * longitude_delta + 180) % 360 - 180)


def merge_fit(raw: bytes, edited_points: object, anchor_index: object,
              fit_anchor: object) -> tuple[bytes, dict]:
    summary = inspect_fit(raw)
    points = validate_points(edited_points)
    if (not isinstance(anchor_index, int) or isinstance(anchor_index, bool)
            or not 0 <= anchor_index < len(points)):
        raise ValueError("Select a valid GPS alignment point")
    anchor = number(fit_anchor, "FIT alignment time")
    if not summary["start"] <= anchor <= summary["end"]:
        raise ValueError("Alignment time must be within the FIT record timeline")
    offset = anchor - points[anchor_index]["time"]
    points = [dict(point, time=point["time"] + offset) for point in points]
    times = [point["time"] for point in points]
    cursor, end = raw[0], len(raw) - 2
    definitions: dict[int, Definition] = {}
    output = bytearray()
    last_timestamp = None
    matched = 0
    while cursor < end:
        header = raw[cursor]
        cursor += 1
        compressed = bool(header & 0x80)
        local = (header >> 5) & 3 if compressed else header & 15
        if not compressed and header & 0x40:
            if cursor + 5 > end:
                raise ValueError("Truncated FIT definition")
            architecture = raw[cursor + 1]
            if architecture not in (0, 1):
                raise ValueError("Invalid FIT architecture")
            endian = "<" if architecture == 0 else ">"
            global_number = struct.unpack_from(endian + "H", raw, cursor + 2)[0]
            count = raw[cursor + 4]
            cursor += 5
            if cursor + count * 3 > end:
                raise ValueError("Truncated FIT field definitions")
            fields = [(raw[i], raw[i + 1], raw[i + 2])
                      for i in range(cursor, cursor + count * 3, 3)]
            cursor += count * 3
            developer = b""
            if header & 0x20:
                if cursor >= end:
                    raise ValueError("Missing FIT developer field count")
                count = raw[cursor]
                cursor += 1
                developer = raw[cursor:cursor + count * 3]
                cursor += count * 3
                if cursor > end or len(developer) != count * 3:
                    raise ValueError("Truncated FIT developer definition")
            definition = Definition(endian, global_number, fields, developer)
            if len({field[0] for field in fields}) != len(fields):
                raise ValueError("Duplicate FIT field definitions")
            definitions[local] = definition
            new_fields = list(fields)
            if global_number == 20:
                if not any(field[0] == 253 for field in fields):
                    new_fields.append((253, 4, 0x86))
                for coordinate in (0, 1):
                    field = next((f for f in fields if f[0] == coordinate), None)
                    if field and field[1:] != (4, 0x85):
                        raise ValueError("Unsupported FIT position field encoding")
                    if not field:
                        new_fields.append((coordinate, 4, 0x85))
                if len(new_fields) > 255:
                    raise ValueError("FIT record definition has no room for GPS fields")
            output.extend(definition.encode(local, new_fields))
            continue
        if local not in definitions:
            raise ValueError("FIT data references an undefined local message")
        definition = definitions[local]
        size = definition.size
        if compressed:
            if any(field[0] == 253 for field in definition.fields) or last_timestamp is None:
                raise ValueError("Compressed FIT records require a prior timestamp and a definition without timestamp")
            timestamp = (last_timestamp & ~31) | (header & 31)
            if timestamp < last_timestamp:
                timestamp += 32
            last_timestamp = timestamp
        if cursor + size > end:
            raise ValueError("Truncated FIT message")
        payload = raw[cursor:cursor + size]
        cursor += size
        values = {}
        start = 0
        for field, length, base_type in definition.fields:
            values[field] = payload[start:start + length]
            start += length
            if field == 253:
                if length != 4 or base_type != 0x86:
                    raise ValueError("Unsupported FIT timestamp encoding")
                value = struct.unpack(definition.endian + "I", values[field])[0]
                if value != 0xFFFFFFFF:
                    last_timestamp = value
        if definition.global_number != 20:
            output.append(header)
            output.extend(payload)
            continue
        output.append(local)
        if compressed:
            values[253] = struct.pack(definition.endian + "I", timestamp)
        if 253 not in values:
            raise ValueError("FIT record has no timestamp")
        time = struct.unpack(definition.endian + "I", values[253])[0] + FIT_EPOCH
        gps = position(points, times, time)
        if gps:
            matched += 1
        for coordinate in (0, 1):
            if gps:
                value = round(gps[coordinate] * (2 ** 31 / 180))
                # +180 degrees is represented by the equivalent -180 meridian.
                if value == 2 ** 31:
                    value = -(2 ** 31)
                values[coordinate] = struct.pack(definition.endian + "i", value)
            elif coordinate not in values:
                values[coordinate] = struct.pack(definition.endian + "i", 0x7FFFFFFF)
        for field, _, _ in definition.fields:
            output.extend(values[field])
        if not any(field[0] == 253 for field in definition.fields):
            output.extend(values[253])
        for coordinate in (0, 1):
            if not any(field[0] == coordinate for field in definition.fields):
                output.extend(values[coordinate])
        output.extend(payload[start:])
    if not matched:
        raise ValueError("No FIT records overlap the edited GPS track")
    header = bytearray(raw[:raw[0]])
    struct.pack_into("<I", header, 4, len(output))
    if len(header) == 14:
        struct.pack_into("<H", header, 12, crc(header[:12]))
    result = header + output
    result.extend(struct.pack("<H", crc(result)))
    inspect_fit(bytes(result))
    return bytes(result), {**summary, "matched": matched, "offset_seconds": offset}
