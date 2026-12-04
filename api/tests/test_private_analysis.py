"""Check the private upload boundary and stored per-file reports."""

from contextlib import asynccontextmanager
from types import SimpleNamespace

import json

import numpy as np
from fastapi.testclient import TestClient
from vercel import blob

from app.main import app
from tests.test_gcms import _write_synthetic_mzml


def test_two_private_uploads_are_independent_and_reopenable(tmp_path, monkeypatch):
    owner = "0x" + "1" * 40
    other_wallet = "0x" + "2" * 40
    root = f"invoka-private/preview/{owner}"
    jobs = ["9" * 13 + digit * 20 for digit in ("a", "b")]
    stored = {}
    for index, (job_id, time) in enumerate(zip(jobs, (60, 120))):
        ext = "mzML" if index == 0 else "mzML.gz"
        sample = tmp_path / f"uploaded-{index}.{ext}"
        _write_synthetic_mzml(
            sample, np.arange(0, 180, 0.5), [(time, 3, 10_000, [(73, 1.0)])], gzip_file=index == 1,
        )
        stored[f"{root}/jobs/{job_id}.json"] = json.dumps(
            {"name": sample.name, "size": sample.stat().st_size},
        ).encode()
        stored[f"{root}/uploads/{job_id}.{ext}"] = sample.read_bytes()

    async def get(path, *, access):
        assert access == "private"
        if path not in stored:
            raise blob.BlobNotFoundError("Missing")
        return SimpleNamespace(body=stored[path])

    async def put(path, data, *, access, content_type):
        assert access == "private"
        assert content_type == "application/json"
        assert path not in stored
        stored[path] = data

    @asynccontextmanager
    async def stream(path, *, access):
        found = await get(path, access=access)

        async def chunks():
            yield found.body

        yield chunks()

    monkeypatch.setattr(blob, "get_blob", get)
    monkeypatch.setattr(blob, "put_blob", put)
    monkeypatch.setattr(blob, "stream_blob", stream)
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("VERCEL_ENV", "preview")
    monkeypatch.setenv("INVOKA_INTERNAL_API_SECRET", "test-secret")
    client = TestClient(app)
    routes = [f"/internal/analyses/{owner}/{job_id}" for job_id in jobs]
    headers = {"x-invoka-internal-token": "test-secret"}
    assert client.post(routes[0]).status_code == 403
    reports = []
    for route in routes:
        response = client.post(route, headers=headers)
        assert response.status_code == 200, response.text
        report = response.json()
        assert "/api/analyses/" in report["result_url"]
        assert client.post(route, headers=headers).json() == report
        reports.append(report)
    assert [report["summary"]["top_peaks"][0]["rt_minutes"] for report in reports] == [1.0, 2.0]
    assert reports[0]["inputs"][0]["sha256"] != reports[1]["inputs"][0]["sha256"]
    assert reports[0]["result_sha256"] != reports[1]["result_sha256"]
    assert client.post(f"/internal/analyses/{other_wallet}/{jobs[0]}", headers=headers).status_code == 404
    assert client.get(f"/reports/{jobs[0]}").status_code == 404
