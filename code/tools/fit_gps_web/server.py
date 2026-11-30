#!/usr/bin/env python3
"""Loopback-only, stateless FIT/GPX merge service."""

import argparse
import io
import json
from pathlib import Path

from flask import Flask, jsonify, request, send_file
from werkzeug.exceptions import HTTPException

if __package__:
    from .merge import inspect_fit, merge_fit, parse_gpx
    from .fit_wind_merge import merge_wind_fits
    from .fit_trim import inspect_timeline, trim_fit
    from ..imu_web.activity import decode_activity
else:
    from merge import inspect_fit, merge_fit, parse_gpx
    from fit_wind_merge import merge_wind_fits
    from fit_trim import inspect_timeline, trim_fit
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from imu_web.activity import decode_activity

ROOT = Path(__file__).resolve().parent
MAX_UPLOAD = 32 * 1024 * 1024


def create_app() -> Flask:
    app = Flask(__name__, static_folder=None)
    app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD

    @app.before_request
    def local_requests_only():
        if request.host.split(":")[0] not in ("127.0.0.1", "localhost"):
            return jsonify(error="Use localhost or 127.0.0.1"), 403
        if request.method == "POST":
            origin = request.headers.get("Origin")
            if origin and origin != request.host_url.rstrip("/"):
                return jsonify(error="Cross-origin uploads are not allowed"), 403
        return None

    @app.after_request
    def no_cache(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response

    @app.errorhandler(ValueError)
    def invalid_input(error):
        app.logger.warning("Rejected FIT/GPX request: %s", error)
        return jsonify(error=str(error)), 400

    @app.errorhandler(HTTPException)
    def http_error(error):
        return jsonify(error=error.description), error.code

    def uploaded_fit() -> bytes:
        upload = request.files.get("fit")
        if upload is None:
            raise ValueError("FIT file is required")
        return upload.read()

    @app.get("/")
    def index():
        return send_file(ROOT / "index.html")

    @app.get("/analyzer")
    def analyzer():
        return send_file(ROOT / "analyzer.html")

    @app.get("/fit-merge")
    def fit_merge_page():
        return send_file(ROOT / "fit-merge.html")

    @app.get("/fit-trim")
    def fit_trim_page():
        return send_file(ROOT / "fit-trim.html")

    @app.get("/<path:name>")
    def asset(name):
        allowed = {"app.js", "fit-merge.js", "fit-trim.js", "style.css", "vendor/leaflet.js", "vendor/leaflet.css",
                   "cda.mjs", "analyzer.mjs", "gps_laps.mjs", "analysis_map.mjs", "report_table.mjs",
                   "interactive_chart.mjs",
                   "vendor/uPlot.iife.min.js", "vendor/uPlot.min.css"}
        if name not in allowed:
            return jsonify(error="Not found"), 404
        return send_file(ROOT / name)

    @app.post("/api/inspect")
    def inspect():
        summary = inspect_fit(uploaded_fit())
        upload = request.files.get("gpx")
        if upload is None:
            raise ValueError("GPX file is required")
        return jsonify(fit=summary, points=parse_gpx(upload.read()))

    @app.post("/api/analyze")
    def analyze():
        raw = uploaded_fit()
        inspect_fit(raw)
        return jsonify(decode_activity(raw))

    @app.post("/api/merge")
    def merge():
        try:
            settings = json.loads(request.form.get("settings", ""))
        except json.JSONDecodeError as error:
            raise ValueError("Invalid merge settings JSON") from error
        if not isinstance(settings, dict):
            raise ValueError("Merge settings must be an object")
        result, report = merge_fit(uploaded_fit(), settings.get("points"),
                                   settings.get("anchor_index"), settings.get("fit_anchor"))
        response = send_file(io.BytesIO(result), mimetype="application/octet-stream",
                             as_attachment=True, download_name="merged-gps.fit")
        response.headers["X-Matched-Records"] = str(report["matched"])
        response.headers["X-Total-Records"] = str(report["records"])
        return response

    @app.post("/api/merge-fits")
    def merge_fits():
        uploads = request.files.getlist("fits")
        result, report = merge_wind_fits([upload.read() for upload in uploads])
        response = send_file(io.BytesIO(result), mimetype="application/octet-stream",
                             as_attachment=True, download_name="merged-wind.fit")
        response.headers["X-Total-Records"] = str(report["records"])
        response.headers["X-Source-Matches"] = ",".join(
            str(source["matched"]) for source in report["sources"])
        return response

    @app.post("/api/trim/inspect")
    def trim_inspect():
        return jsonify(inspect_timeline(uploaded_fit()))

    @app.post("/api/trim")
    def trim():
        try:
            settings = json.loads(request.form.get("settings", ""))
        except json.JSONDecodeError as error:
            raise ValueError("Invalid trim settings JSON") from error
        if not isinstance(settings, dict):
            raise ValueError("Trim settings must be an object")
        result, report = trim_fit(uploaded_fit(), settings.get("start"), settings.get("end"))
        response = send_file(io.BytesIO(result), mimetype="application/octet-stream",
                             as_attachment=True, download_name="trimmed.fit")
        response.headers["X-Trimmed-Records"] = str(report["records"])
        response.headers["X-Timer-Known"] = "1" if report["timer_known"] else "0"
        response.headers["X-Distance-Known"] = "1" if report["distance_known"] else "0"
        return response

    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args()
    create_app().run(host="127.0.0.1", port=args.port, debug=False, threaded=False)
