"""Execute the real project FIT writer, then independently decode merged FITs."""

import hashlib
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest

import fitdecode

from .merge import FIT_EPOCH, crc, inspect_fit, merge_fit, parse_gpx
from .fit_wind_merge import _frames, merge_wind_fits
from .fit_trim import inspect_timeline, trim_fit
from .server import create_app

ROOT = Path(__file__).resolve().parents[2]
RESULTS = ROOT / "test/results/fit-gps"


def decoded(raw):
    with fitdecode.FitReader(io.BytesIO(raw), check_crc=fitdecode.CrcCheck.RAISE,
                             error_handling=fitdecode.ErrorHandling.RAISE,
                             keep_raw_chunks=True) as reader:
        return [message for message in reader if isinstance(message, fitdecode.FitDataMessage)]


def preserved_fields(raw):
    return [(message.global_mesg_num, [
        (field.name, field.units, repr(field.raw_value))
        for field in message.fields
        if (field.field_def is not None or field.name == "timestamp") and not (
            message.global_mesg_num == 20 and not getattr(field.field_def, "is_dev", False)
            and field.name in ("position_lat", "position_long"))
    ]) for message in decoded(raw)]


def non_wind_fields(raw):
    return [(message.global_mesg_num, [
        (field.name, field.units, repr(field.raw_value))
        for field in message.fields
        if (field.field_def is not None or field.name == "timestamp")
        and not (getattr(field.field_def, "is_dev", False) and field.name == "airspeed")
    ]) for message in decoded(raw) if message.global_mesg_num not in (206, 207)]


def envelope(data, header_size=14):
    header = bytearray(struct.pack("<BBHI4s", header_size, 0x20, 2100, len(data), b".FIT"))
    if header_size == 14:
        header.extend(struct.pack("<H", crc(header)))
    result = header + data
    return bytes(result + struct.pack("<H", crc(result)))


def simple_fit(endian="<", compressed=False, existing=False, header_size=14):
    fields = [(253, 4, 0x86), (7, 2, 0x84), (13, 1, 1)]
    if existing:
        fields.extend([(0, 4, 0x85), (1, 4, 0x85)])
    definition = (bytes([0x40, 0, int(endian == ">")]) + struct.pack(endian + "H", 20)
                  + bytes([len(fields)]) + bytes(x for field in fields for x in field))
    start = 0x4000001E
    data = bytearray(definition)
    for index in range(4):
        if compressed and index:
            if index == 1:
                short_fields = fields[1:]
                data.extend(bytes([0x40, 0, int(endian == ">")]) + struct.pack(endian + "H", 20)
                            + bytes([len(short_fields)]) + bytes(x for field in short_fields for x in field))
            data.append(0x80 | ((start + index) & 31))
        else:
            data.append(0)
            data.extend(struct.pack(endian + "I", start + index))
        data.extend(struct.pack(endian + "Hb", 250 + index, -5))
        if existing:
            data.extend(struct.pack(endian + "ii", 12345, 67890))
    return envelope(data, header_size), start + FIT_EPOCH


class MergeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        RESULTS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="fit-gps-test-") as directory:
            executable = str(Path(directory) / "fit-writer")
            subprocess.run(["c++", "-std=c++17", "-Isrc", "src/fit_activity.cpp",
                            "test/host/fit_activity_test.cpp", "-o", executable],
                           cwd=ROOT, check=True)
            subprocess.run([executable, str(RESULTS / "source.fit")], check=True)
        cls.raw = (RESULTS / "source.fit").read_bytes()
        cls.summary = inspect_fit(cls.raw)
        cls.start = cls.summary["start"]

    def points(self, start=None, duration=2):
        start = self.start if start is None else start
        return [{"time": start, "lat": 31.0, "lon": 121.0, "segment": 0},
                {"time": start + duration, "lat": 31.02, "lon": 121.04, "segment": 0}]

    def wind_source(self, values, units="m/s"):
        data = self.raw[14:-2]
        old = struct.pack("<ffffB", 11.2, -1, -15, 1.225, 1)
        for value in values:
            wind = b"\xff" * 4 if value is None else struct.pack("<f", value)
            data = data.replace(old, wind + old[4:], 1)
        if units != "m/s":
            data = data.replace(b"m/s" + b"\0" * 5, units.encode().ljust(8, b"\0"), 1)
        return envelope(data)

    def test_trim_preserves_selected_records_and_rebuilds_summaries(self):
        merged, _ = merge_fit(self.raw, self.points(), 0, self.start)
        source = self.wind_source([1, 0, 7])
        merged, _ = merge_wind_fits([merged, source])
        result, report = trim_fit(merged, self.start + 1, self.start + 2)
        messages = decoded(result)
        records = [message for message in messages if message.name == "record"]
        original = [message for message in decoded(merged) if message.name == "record"][1:]
        self.assertEqual(len(records), 2)
        for expected, actual in zip(original, records):
            self.assertEqual([(field.name, field.units, field.raw_value) for field in expected.fields],
                             [(field.name, field.units, field.raw_value) for field in actual.fields])
        self.assertEqual([record.get_value("power") for record in records], [250, 250])
        self.assertEqual([record.get_value("airspeed") for record in records], [0, 7])
        self.assertTrue(all(record.get_value("position_lat") is not None for record in records))
        for name in ("lap", "session"):
            summaries = [message for message in messages if message.name == name]
            self.assertEqual(len(summaries), 1)
            self.assertEqual(summaries[0].get_value("total_elapsed_time"), 1)
            self.assertEqual(summaries[0].get_value("total_timer_time"), 1)
            self.assertEqual(summaries[0].get_value("total_distance"), 10)
            self.assertEqual(summaries[0].get_value("sport"), "cycling")
            self.assertEqual(summaries[0].get_value("start_time").timestamp(), self.start + 1)
        self.assertEqual(report["records"], 2)
        self.assertTrue(report["timer_known"])
        self.assertTrue(report["distance_known"])
        (RESULTS / "trimmed.fit").write_bytes(result)
        (RESULTS / "trim-validation.json").write_text(json.dumps({
            **report, "sha256": hashlib.sha256(result).hexdigest(),
            "expected_airspeed_mps": [0, 7], "expected_power_w": [250, 250],
            "validation": "strict FIT CRC; selected raw fields and units preserved; summaries checked",
        }, indent=2), encoding="utf-8")

    def test_trim_compressed_developer_records_and_endian(self):
        data = bytearray()
        definition = None
        count = 0
        for frame in _frames(self.raw):
            if isinstance(frame, fitdecode.FitDefinitionMessage) and frame.global_mesg_num == 20:
                definition = frame.chunk.bytes
                self.assertEqual(definition[6:9], bytes([253, 4, 0x86]))
            if not isinstance(frame, (fitdecode.FitDefinitionMessage, fitdecode.FitDataMessage)):
                continue
            if isinstance(frame, fitdecode.FitDataMessage) and frame.global_mesg_num == 20:
                if count == 0:
                    data.extend(frame.chunk.bytes)
                    compressed_def = (bytes([(definition[0] & 0xf0)]) + definition[1:5]
                                      + bytes([definition[5] - 1]) + definition[9:])
                    data.extend(compressed_def)
                else:
                    timestamp = int(frame.get_value("timestamp").timestamp() - FIT_EPOCH)
                    data.append(0x80 | (timestamp & 31))
                    data.extend(frame.chunk.bytes[5:])
                count += 1
            else:
                data.extend(frame.chunk.bytes)
        compressed = envelope(data)
        self.assertEqual(len([m for m in decoded(compressed) if m.name == "record"]), 3)
        result, _ = trim_fit(compressed, self.start + 1, self.start + 2)
        expected = [m for m in decoded(compressed) if m.name == "record"][1:]
        actual = [m for m in decoded(result) if m.name == "record"]
        for before, after in zip(expected, actual):
            self.assertEqual(sorted((f.name, f.units, f.raw_value) for f in before.fields),
                             sorted((f.name, f.units, f.raw_value) for f in after.fields))
        for endian in ("<", ">"):
            for compressed in (False, True):
                for header_size in (12, 14):
                    with self.subTest(endian=endian, compressed=compressed, header_size=header_size):
                        raw, start = simple_fit(endian, compressed, True, header_size)
                        result, report = trim_fit(raw, start + 1, start + 2)
                        records = [m for m in decoded(result) if m.name == "record"]
                        self.assertEqual([m.get_value("timestamp").timestamp() for m in records],
                                         [start + 1, start + 2])
                        self.assertEqual([m.get_value("power") for m in records], [251, 252])
                        self.assertFalse(report["timer_known"])
                        self.assertIsNone(next(m for m in decoded(result) if m.name == "lap")
                                          .get_value("total_timer_time"))

    def test_trim_pauses_duplicate_times_and_invalid_ranges(self):
        data = bytearray()
        count = 0
        for frame in _frames(self.raw):
            if not isinstance(frame, (fitdecode.FitDefinitionMessage, fitdecode.FitDataMessage)):
                continue
            data.extend(frame.chunk.bytes)
            if isinstance(frame, fitdecode.FitDataMessage) and frame.global_mesg_num == 20:
                count += 1
                if count in (1, 2):
                    data.extend(bytes([3]) + struct.pack("<I", int(self.start - FIT_EPOCH) + count)
                                + bytes([0, 4 if count == 1 else 0]))
        paused = envelope(data)
        result, report = trim_fit(paused, self.start, self.start + 2)
        session = next(m for m in decoded(result) if m.name == "session")
        self.assertEqual(session.get_value("total_timer_time"), 1)
        self.assertTrue(report["timer_known"])
        events = [m for m in decoded(result) if m.name == "event"]
        self.assertEqual([m.get_value("event_type") for m in events],
                         ["start", "stop_all", "start", "stop_all"])

        raw, start = simple_fit(existing=True)
        data = bytearray()
        count = 0
        for frame in _frames(raw):
            if not isinstance(frame, (fitdecode.FitDefinitionMessage, fitdecode.FitDataMessage)):
                continue
            chunk = frame.chunk.bytes
            if isinstance(frame, fitdecode.FitDataMessage) and frame.global_mesg_num == 20:
                if count == 2:
                    chunk = chunk[:1] + struct.pack("<I", int(start - FIT_EPOCH) + 1) + chunk[5:]
                count += 1
            data.extend(chunk)
        duplicate = envelope(data)
        self.assertEqual(inspect_timeline(duplicate)["times"], [start, start + 1, start + 3])
        result, _ = trim_fit(duplicate, start + 1, start + 1)
        records = [m for m in decoded(result) if m.name == "record"]
        self.assertEqual([m.get_value("power") for m in records], [251, 252])
        for left, right in ((start + 2, start + 2), (start + 2, start + 1),
                            (start - 1, start), (start, start + 4), (True, start), (start, 1.5)):
            with self.subTest(left=left, right=right), self.assertRaises(ValueError):
                trim_fit(duplicate, left, right)
        with self.assertRaises(ValueError):
            trim_fit(duplicate[:-1], start, start + 1)

    def test_trim_http_upload_download_and_errors(self):
        client = create_app().test_client()
        for path in ("/fit-trim", "/fit-trim.js"):
            with client.get(path) as response:
                self.assertEqual(response.status_code, 200)
        response = client.post("/api/trim/inspect", data={"fit": (io.BytesIO(self.raw), "ride.fit")})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["times"], [self.start, self.start + 1, self.start + 2])
        response = client.post("/api/trim", data={"fit": (io.BytesIO(self.raw), "ride.fit"),
                                                  "settings": json.dumps({"start": self.start + 1, "end": self.start + 2})})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["X-Trimmed-Records"], "2")
        self.assertIn("trimmed.fit", response.headers["Content-Disposition"])
        self.assertEqual(len([m for m in decoded(response.data) if m.name == "record"]), 2)
        for settings in ("invalid", "null", '{"start":0,"end":1}'):
            response = client.post("/api/trim", data={"fit": (io.BytesIO(self.raw), "ride.fit"),
                                                      "settings": settings})
            self.assertEqual(response.status_code, 400)
            self.assertIn("error", response.json)

    def test_merge_wind_fit_order_units_missing_and_preservation(self):
        base, _ = merge_fit(self.raw, self.points(), 0, self.start)
        first = self.wind_source([3.6, 18, None], "km/h")
        second = self.wind_source([None, 0, 7])
        result, report = merge_wind_fits([base, first, second])
        self.assertEqual(report["records"], 3)
        self.assertEqual([source["matched"] for source in report["sources"]], [2, 2])
        self.assertEqual(non_wind_fields(base), non_wind_fields(result))
        records = [message for message in decoded(result) if message.name == "record"]
        for record, expected in zip(records, (1, 0, 7)):
            self.assertAlmostEqual(record.get_value("airspeed"), expected, places=5)
            self.assertEqual(record.get_field("airspeed").units, "m/s")
            self.assertEqual(sum(field.name == "airspeed" for field in record.fields), 1)
            self.assertEqual(record.get_value("power"), 250)
            self.assertIsNotNone(record.get_value("position_lat"))
        reversed_result, _ = merge_wind_fits([base, second, first])
        reversed_records = [message for message in decoded(reversed_result) if message.name == "record"]
        self.assertAlmostEqual(reversed_records[1].get_value("airspeed"), 5)
        (RESULTS / "merged-wind.fit").write_bytes(result)
        (RESULTS / "wind-validation.json").write_text(json.dumps({
            **report, "sha256": hashlib.sha256(result).hexdigest(),
            "expected_airspeed_mps": [1, 0, 7],
            "validation": "strict FIT CRC; base non-wind fields preserved",
        }, indent=2), encoding="utf-8")

    def test_merge_wind_preserves_unmatched_and_rejects_bad_inputs(self):
        base, _ = merge_fit(self.raw, self.points(), 0, self.start)
        source = self.wind_source([None, 4, None])
        result, _ = merge_wind_fits([base, source])
        records = [message for message in decoded(result) if message.name == "record"]
        for record, expected in zip(records, (11.2, 4, 11.2)):
            self.assertAlmostEqual(record.get_value("airspeed"), expected, places=5)
        for files in ([base], [self.raw, source], [base, self.raw[:-1]],
                      [base, self.wind_source([1, 2, 3], "knots")],
                      [base, self.wind_source([None, None, None])]):
            with self.subTest(count=len(files)), self.assertRaises(ValueError):
                merge_wind_fits(files)

    def test_merge_wind_plain_base_endian_compressed_and_unmatched(self):
        source = self.wind_source([2, 3, 4])
        target = 0x4000001E
        data = source[14:-2]
        for index in range(3):
            old = bytes([4]) + struct.pack("<I", int(self.start - FIT_EPOCH) + index)
            data = data.replace(old, bytes([4]) + struct.pack("<I", target + index), 1)
        source = envelope(data)
        for endian in ("<", ">"):
            for compressed in (False, True):
                for header_size in (12, 14):
                    with self.subTest(endian=endian, compressed=compressed, header_size=header_size):
                        base, _ = simple_fit(endian, compressed, True, header_size)
                        prefix = bytes([0x4f, 0, 0]) + struct.pack("<H", 21) + bytes([1, 1, 1, 0])
                        base = envelope(prefix + base[header_size:-2] + bytes([15, 1]), header_size)
                        result, report = merge_wind_fits([base, source])
                        self.assertEqual(report["sources"][0]["matched"], 3)
                        self.assertEqual(non_wind_fields(base), non_wind_fields(result))
                        records = [message for message in decoded(result) if message.name == "record"]
                        self.assertEqual([record.get_value("airspeed") for record in records],
                                         [2, 3, 4, None])
        with self.assertRaisesRegex(ValueError, "No source airspeed timestamps"):
            merge_wind_fits([base, self.raw])

    def test_merge_fits_http_order_errors_and_analysis(self):
        base, _ = merge_fit(self.raw, self.points(), 0, self.start)
        source = self.wind_source([3.6, 18, 36], "km/h")
        client = create_app().test_client()
        for path in ("/fit-merge", "/fit-merge.js"):
            with client.get(path) as response:
                self.assertEqual(response.status_code, 200)
        response = client.post("/api/merge-fits", data={"fits": [
            (io.BytesIO(base), "base.fit"), (io.BytesIO(source), "wind.fit")]})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["X-Source-Matches"], "3")
        self.assertIn("merged-wind.fit", response.headers["Content-Disposition"])
        analysis = client.post("/api/analyze", data={"fit": (io.BytesIO(response.data), "merged.fit")})
        self.assertEqual(analysis.status_code, 200)
        for row, expected in zip(analysis.json["records"], [1, 5, 10]):
            self.assertAlmostEqual(row["wind_mps"], expected, places=5)
        response = client.post("/api/merge-fits", data={"fits": [
            (io.BytesIO(source), "no-gps.fit"), (io.BytesIO(base), "base.fit")]})
        self.assertEqual(response.status_code, 400)
        self.assertIn("GPS", response.json["error"])

    def test_project_wind_power_bytes_units_events_and_summaries_preserved(self):
        points = self.points(start=self.start - 86400)
        result, report = merge_fit(self.raw, points, 0, self.start)
        self.assertEqual(report["matched"], 3)
        self.assertEqual(report["offset_seconds"], 86400)
        self.assertEqual(preserved_fields(self.raw), preserved_fields(result))
        records = [m for m in decoded(result) if m.name == "record"]
        for index, record in enumerate(records):
            self.assertAlmostEqual(record.get_value("airspeed"), 11.2, places=5)
            self.assertEqual(record.get_field("airspeed").units, "m/s")
            self.assertEqual(record.get_value("power"), 250)
            self.assertEqual(record.get_value("power_source"), 1)
            self.assertAlmostEqual(record.get_value("position_lat") * 180 / 2**31,
                                   31 + index * .01, places=6)
            self.assertAlmostEqual(record.get_value("position_long") * 180 / 2**31,
                                   121 + index * .02, places=6)
        # The original developer payload must appear unchanged in every output record.
        developer = struct.pack("<ffffB", 11.2, -1, -15, 1.225, 1)
        self.assertEqual(result.count(developer), 3)
        (RESULTS / "merged.fit").write_bytes(result)
        (RESULTS / "validation.json").write_text(json.dumps({
            **report, "sha256": hashlib.sha256(result).hexdigest(),
            "validation": "fitdecode strict CRC; all non-GPS raw values/units/messages equal",
            "expected_airspeed_mps": 11.2, "expected_power_w": 250,
        }, indent=2), encoding="utf-8")

    def test_crop_no_extrapolation_segment_gaps_and_original_coordinates(self):
        points = self.points(start=self.start + 1, duration=2)
        result, report = merge_fit(self.raw, points, 0, self.start + 1)
        self.assertEqual(report["matched"], 2)
        records = [m for m in decoded(result) if m.name == "record"]
        self.assertIsNone(records[0].get_value("position_lat"))
        self.assertEqual(len(records), 3)
        points = self.points()
        points[1]["segment"] = 1
        result, report = merge_fit(self.raw, points, 0, self.start)
        self.assertEqual(report["matched"], 2)
        records = [m for m in decoded(result) if m.name == "record"]
        self.assertIsNone(records[1].get_value("position_lat"))
        raw, start = simple_fit(existing=True)
        result, report = merge_fit(raw, self.points(start + 1), 0, start + 1)
        records = [m for m in decoded(result) if m.name == "record"]
        self.assertEqual(records[0].get_value("position_lat"), 12345)
        self.assertEqual(preserved_fields(raw), preserved_fields(result))

    def test_big_endian_compressed_wrap_existing_fields_and_12_byte_header(self):
        for endian in ("<", ">"):
            for compressed in (False, True):
                for existing in (False, True):
                    for header_size in (12, 14):
                        with self.subTest(endian=endian, compressed=compressed,
                                          existing=existing, header_size=header_size):
                            raw, start = simple_fit(endian, compressed, existing, header_size)
                            result, report = merge_fit(raw, self.points(start, 3), 0, start)
                            self.assertEqual(report["matched"], 4)
                            self.assertEqual(preserved_fields(raw), preserved_fields(result))
                            records = decoded(result)
                            for index, record in enumerate(records):
                                self.assertEqual(record.get_value("timestamp").timestamp(), start + index)
                                self.assertAlmostEqual(record.get_value("position_lat") * 180 / 2**31,
                                                       31 + .02 * index / 3, places=6)

    def test_date_line_interpolation_and_alignment_at_nonfirst_point(self):
        points = self.points()
        points[0]["lon"], points[1]["lon"] = 179, -179
        result, _ = merge_fit(self.raw, points, 1, self.start + 2)
        middle = [m for m in decoded(result) if m.name == "record"][1]
        self.assertAlmostEqual(abs(middle.get_value("position_long") * 180 / 2**31), 180)

    def test_invalid_fit_and_merge_settings_are_rejected(self):
        bad = bytearray(self.raw)
        bad[30] ^= 1
        for raw in (bytes(bad), self.raw[:-1], self.raw + self.raw, b"not fit"):
            with self.subTest(raw_size=len(raw)), self.assertRaises(ValueError):
                merge_fit(raw, self.points(), 0, self.start)
        cases = [
            ([], 0, self.start),
            (self.points(), True, self.start),
            (self.points(), -1, self.start),
            (self.points(), 0, self.start - 1),
            (self.points(), 0, float("nan")),
            ([dict(p, lat=91) for p in self.points()], 0, self.start),
            ([dict(p, lon=float("inf")) for p in self.points()], 0, self.start),
            ([dict(p, time=self.start) for p in self.points()], 0, self.start),
            ([dict(p, segment=True) for p in self.points()], 0, self.start),
        ]
        for points, index, anchor in cases:
            with self.subTest(points=points, index=index), self.assertRaises(ValueError):
                merge_fit(self.raw, points, index, anchor)
        # Alignment occurs between FIT samples, but neither disconnected singleton
        # GPX segment covers an actual record.
        points = self.points(duration=.1)
        points[1]["segment"] = 1
        with self.assertRaisesRegex(ValueError, "No FIT records overlap"):
            merge_fit(self.raw, points, 0, self.start + .5)

    def test_gpx_namespaces_timezone_segments_and_errors(self):
        raw = b'''<gpx xmlns="http://www.topografix.com/GPX/1/1"><trk>
        <trkseg><trkpt lat="31" lon="121"><time>2026-10-20T08:00:00+08:00</time></trkpt></trkseg>
        <trkseg><trkpt lat="31.1" lon="121.1"><time>2026-10-20T00:00:02Z</time></trkpt></trkseg>
        </trk></gpx>'''
        points = parse_gpx(raw)
        self.assertEqual(points[1]["time"] - points[0]["time"], 2)
        self.assertNotEqual(points[0]["segment"], points[1]["segment"])
        for bad in (b"<invalid", b"<xml/>", raw.replace(b"+08:00", b""),
                    raw.replace(b"00:00:02Z", b"00:00:00Z"),
                    raw.replace(b'lat="31"', b'lat="nan"'),
                    b'<!DOCTYPE gpx [<!ENTITY x "bad">]><gpx/>',
                    '<!DOCTYPE gpx><gpx/>'.encode("utf-16"), b"<gpx><rte/></gpx>"):
            with self.subTest(raw=bad), self.assertRaises(ValueError):
                parse_gpx(bad)

    def test_analyze_merged_fit_through_real_decoder_and_browser_model(self):
        merged, _ = merge_fit(self.raw, self.points(), 0, self.start)
        client = create_app().test_client()
        for path in ("/analyzer", "/analyzer.mjs", "/cda.mjs",
                     "/vendor/uPlot.iife.min.js", "/vendor/uPlot.min.css"):
            with client.get(path) as response:
                self.assertEqual(response.status_code, 200)
        response = client.post("/api/analyze", data={"fit": (io.BytesIO(merged), "merged.fit")})
        self.assertEqual(response.status_code, 200, response.json)
        activity = response.json
        self.assertEqual(len(activity["records"]), 3)
        self.assertEqual(activity["summary"]["wind_input_units"], ["m/s"])
        for record in activity["records"]:
            self.assertAlmostEqual(record["wind_mps"], 11.2, places=5)
            self.assertEqual(record["power_w"], 250)
            self.assertEqual(record["speed_mps"], 10)
            self.assertEqual(record["power_source"], 1)
            self.assertAlmostEqual(record["air_density"], 1.225, places=5)
        self.assertAlmostEqual(activity["records"][1]["position"]["lat"], 31.01, places=5)
        self.assertAlmostEqual(activity["records"][1]["position"]["lon"], 121.02, places=5)
        execution = subprocess.run([
            "node", "--input-type=module", "-e",
            "import {analyzeRecords} from './tools/fit_gps_web/cda.mjs';"
            "import {readFileSync} from 'node:fs';"
            "console.log(JSON.stringify(analyzeRecords(JSON.parse(readFileSync(0,'utf8')))));"
        ], cwd=ROOT, input=json.dumps(activity["records"]), text=True, capture_output=True, check=True)
        result = json.loads(execution.stdout)
        self.assertEqual(result["valid"], 3)
        self.assertAlmostEqual(result["median"], 0.24719839105535113, places=7)
        for sample in result["samples"]:
            self.assertAlmostEqual(sample["cda"], 0.24719839105535113, places=7)
        (RESULTS / "analyzed.json").write_text(json.dumps({
            "sha256": hashlib.sha256(merged).hexdigest(),
            "activity": activity, "calculation": result,
        }, indent=2), encoding="utf-8")

    def test_analyze_wind_units_missing_wind_and_disconnected_power(self):
        client = create_app().test_client()
        original_data = self.raw[14:-2]
        payload = struct.pack("<ffffB", 11.2, -1, -15, 1.225, 1)
        variants = [
            (original_data.replace(b"airspeed\0", b"old_wind\0"), None, 250),
            (original_data.replace(b"m/s" + b"\0" * 5, b"knots" + b"\0" * 3), None, 250),
            (original_data.replace(b"m/s" + b"\0" * 5, b"km/h" + b"\0" * 4)
             .replace(payload, struct.pack("<ffffB", 40.32, -1, -15, 1.225, 1)), 11.2, 250),
            (original_data.replace(payload, payload[:-1] + b"\0"), 11.2, None),
        ]
        for data, wind, power in variants:
            response = client.post("/api/analyze", data={"fit": (io.BytesIO(envelope(data)), "test.fit")})
            self.assertEqual(response.status_code, 200, response.json)
            for record in response.json["records"]:
                self.assertIsNone(record["position"])
                self.assertEqual(record["speed_mps"], 10)
                self.assertEqual(record["power_w"], power)
                if wind is None:
                    self.assertIsNone(record["wind_mps"])
                    self.assertTrue(response.json["summary"]["warnings"])
                else:
                    self.assertAlmostEqual(record["wind_mps"], wind, places=5)
        for raw in (self.raw[:-1], b"not FIT"):
            response = client.post("/api/analyze", data={"fit": (io.BytesIO(raw), "bad.fit")})
            self.assertEqual(response.status_code, 400)
            self.assertIn("error", response.json)

    def test_http_upload_download_errors_limits_and_local_origin(self):
        app = create_app()
        app.config["TESTING"] = True
        client = app.test_client()
        for path in ("/", "/vendor/leaflet.js"):
            with client.get(path) as response:
                self.assertEqual(response.status_code, 200)
        self.assertEqual(client.get("/merge.py").status_code, 404)
        self.assertEqual(client.get("/", headers={"Host": "untrusted.example"}).status_code, 403)
        self.assertEqual(client.post("/api/merge", headers={"Origin": "https://untrusted.example"}).status_code, 403)
        self.assertEqual(client.post("/api/inspect").status_code, 400)
        gpx = (f'<gpx><trk><trkseg><trkpt lat="31" lon="121"><time>'
               f'{datetime.fromtimestamp(self.start, timezone.utc).isoformat()}'
               f'</time></trkpt><trkpt lat="31.02" lon="121.04"><time>'
               f'{datetime.fromtimestamp(self.start + 2, timezone.utc).isoformat()}'
               '</time></trkpt></trkseg></trk></gpx>').encode()
        response = client.post("/api/inspect", data={
            "fit": (io.BytesIO(self.raw), "source.fit"), "gpx": (io.BytesIO(gpx), "track.gpx")})
        self.assertEqual(response.status_code, 200, response.json)
        settings = {"points": response.json["points"], "anchor_index": 0, "fit_anchor": self.start}
        response = client.post("/api/merge", data={
            "fit": (io.BytesIO(self.raw), "source.fit"), "settings": json.dumps(settings)})
        self.assertEqual(response.status_code, 200)
        self.assertIn('filename=merged-gps.fit', response.headers["Content-Disposition"])
        self.assertEqual(response.headers["X-Matched-Records"], "3")
        self.assertEqual(preserved_fields(self.raw), preserved_fields(response.data))
        for settings in ("not json", "null", '{"points":[]}'):
            response = client.post("/api/merge", data={
                "fit": (io.BytesIO(self.raw), "source.fit"), "settings": settings})
            self.assertEqual(response.status_code, 400)
            self.assertIn("error", response.json)
        app.config["MAX_CONTENT_LENGTH"] = 100
        response = client.post("/api/merge", data=b"x" * 101, content_type="multipart/form-data")
        self.assertEqual(response.status_code, 413)


if __name__ == "__main__":
    unittest.main()
