"""Merge developer airspeed into a GPS FIT without rewriting other fields."""

from __future__ import annotations

import io
import math
import struct
from datetime import datetime

import fitdecode

if __package__:
    from .merge import crc, inspect_fit
else:
    from merge import crc, inspect_fit

MAX_FITS = 20


def _frames(raw: bytes):
    with fitdecode.FitReader(io.BytesIO(raw), keep_raw_chunks=True,
                             check_crc=fitdecode.CrcCheck.RAISE,
                             error_handling=fitdecode.ErrorHandling.RAISE) as reader:
        yield from reader


def _wind(message):
    fields = [field for field in message.fields
              if getattr(field.field_def, "is_dev", False)
              and isinstance(field.name, str) and field.name.casefold() == "airspeed"]
    if len(fields) > 1:
        raise ValueError("A FIT record contains multiple airspeed fields")
    if not fields:
        return None
    field = fields[0]
    units = (field.units or "").strip().lower()
    if units not in ("m/s", "km/h"):
        raise ValueError(f"Unsupported airspeed unit: {units or '(missing)'}")
    value = field.value
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Airspeed must be a scalar number")
    if not math.isfinite(value) or value < 0:
        return None
    return value / 3.6 if units == "km/h" else float(value)


def _timestamp(message):
    value = message.get_value("timestamp", fallback=None)
    if not isinstance(value, datetime) or value.tzinfo is None:
        raise ValueError("Every FIT record requires a valid UTC timestamp")
    return value


def _metadata(index: int) -> bytes:
    app_id = b"AeroProbeWind\x00\x00\x01"
    dev = (bytes([0x4f, 0, 0]) + struct.pack("<H", 207)
           + bytes([2, 1, 16, 0x0d, 3, 1, 2, 15]) + app_id + bytes([index]))
    desc = (bytes([0x4f, 0, 0]) + struct.pack("<H", 206)
            + bytes([5, 0, 1, 2, 1, 1, 2, 2, 1, 2, 3, 24, 7, 8, 8, 7, 15])
            + bytes([index, 0, 0x88]) + b"airspeed".ljust(24, b"\0")
            + b"m/s".ljust(8, b"\0"))
    return dev + desc


def merge_wind_fits(files: list[bytes]) -> tuple[bytes, dict]:
    if not 2 <= len(files) <= MAX_FITS:
        raise ValueError(f"Upload 2 to {MAX_FITS} FIT files")
    for raw in files:
        inspect_fit(raw)

    base = files[0]
    used_indices = set()
    base_records = []
    gps_count = 0
    for frame in _frames(base):
        if isinstance(frame, fitdecode.FitDefinitionMessage):
            used_indices.update(field.dev_data_index for field in frame.dev_field_defs)
        if not isinstance(frame, fitdecode.FitDataMessage):
            continue
        if frame.global_mesg_num in (206, 207):
            index = frame.get_value("developer_data_index", fallback=None)
            if isinstance(index, int):
                used_indices.add(index)
        if frame.global_mesg_num == 20:
            lat = frame.get_value("position_lat", fallback=None)
            lon = frame.get_value("position_long", fallback=None)
            if (isinstance(lat, int) and isinstance(lon, int)
                    and -(2**30) <= lat <= 2**30 and -(2**31) <= lon < 2**31):
                gps_count += 1
            base_records.append((_timestamp(frame), _wind(frame)))
    if not gps_count:
        raise ValueError("The first FIT must contain valid GPS positions")
    try:
        index = next(i for i in range(255) if i not in used_indices)
    except StopIteration as error:
        raise ValueError("No unused FIT developer data index") from error

    winds = [wind for _, wind in base_records]
    by_time: dict[datetime, list[int]] = {}
    for i, (timestamp, _) in enumerate(base_records):
        by_time.setdefault(timestamp, []).append(i)
    source_reports = []
    for source_number, raw in enumerate(files[1:], 2):
        samples = {}
        for frame in _frames(raw):
            if isinstance(frame, fitdecode.FitDataMessage) and frame.global_mesg_num == 20:
                wind = _wind(frame)
                if wind is not None:
                    samples[_timestamp(frame)] = wind
        if not samples:
            raise ValueError(f"FIT #{source_number} has no valid airspeed in m/s or km/h")
        matched = 0
        for timestamp, wind in samples.items():
            for record_index in by_time.get(timestamp, ()):
                winds[record_index] = wind
                matched += 1
        source_reports.append({"file": source_number, "samples": len(samples), "matched": matched})
    if not any(report["matched"] for report in source_reports):
        raise ValueError("No source airspeed timestamps match the first FIT")

    output = bytearray()
    definitions = {}
    record_index = 0
    metadata_added = False
    for frame in _frames(base):
        if not isinstance(frame, (fitdecode.FitDefinitionMessage, fitdecode.FitDataMessage)):
            continue
        chunk = frame.chunk.bytes
        if isinstance(frame, fitdecode.FitDefinitionMessage):
            local = frame.local_mesg_num
            if frame.global_mesg_num != 20:
                output.extend(chunk)
                definitions[local] = chunk
                continue
            if not metadata_added:
                output.extend(_metadata(index))
                if 15 in definitions:
                    output.extend(definitions[15])
                metadata_added = True
            dev = frame.dev_field_defs
            if any(field.field is None or field.name is None for field in dev):
                raise ValueError("FIT has an unresolved developer field definition")
            keep = [not (isinstance(field.name, str) and field.name.casefold() == "airspeed")
                    for field in dev]
            remaining = [field for field, retained in zip(dev, keep) if retained]
            if len(remaining) >= 255:
                raise ValueError("FIT record definition has no room for airspeed")
            normal_end = 6 + len(frame.field_defs) * 3
            output.extend(bytes([chunk[0] | 0x20]) + chunk[1:normal_end])
            output.append(len(remaining) + 1)
            for field in remaining:
                output.extend(bytes([field.def_num, field.size, field.dev_data_index]))
            output.extend(bytes([0, 4, index]))
            definitions[local] = (sum(field.size for field in frame.field_defs), dev, keep)
        elif frame.global_mesg_num == 20:
            normal_size, dev, keep = definitions[frame.local_mesg_num]
            output.extend(chunk[:1 + normal_size])
            cursor = 1 + normal_size
            for field, retained in zip(dev, keep):
                if retained:
                    output.extend(chunk[cursor:cursor + field.size])
                cursor += field.size
            value = winds[record_index]
            try:
                output.extend(b"\xff" * 4 if value is None else struct.pack(frame.def_mesg.endian + "f", value))
            except (OverflowError, struct.error) as error:
                raise ValueError("Airspeed cannot be represented as FIT float32") from error
            record_index += 1
        else:
            output.extend(chunk)
    header = bytearray(base[:base[0]])
    struct.pack_into("<I", header, 4, len(output))
    if len(header) == 14:
        struct.pack_into("<H", header, 12, crc(header[:12]))
    result = header + output
    result.extend(struct.pack("<H", crc(result)))
    inspect_fit(bytes(result))
    return bytes(result), {"records": len(base_records), "gps_records": gps_count,
                           "sources": source_reports}
