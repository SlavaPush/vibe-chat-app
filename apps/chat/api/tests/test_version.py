import subprocess
import sys
from pathlib import Path
from uuid import UUID

import pytest
from fastapi.testclient import TestClient

from app.main import app

API_DIR = Path(__file__).resolve().parents[1]
SHA = "4bd1e4fc3499c2729730a7f807efb8676a92dcb6"


@pytest.fixture
def version(monkeypatch):
    monkeypatch.delenv("APP_VERSION", raising=False)
    monkeypatch.delenv("RENDER_GIT_COMMIT", raising=False)

    def read(**values) -> dict:
        for name, value in values.items():
            monkeypatch.setenv(name, value)
        response = TestClient(app).get("/api/version")
        assert response.status_code == 200
        assert set(response.json()) == {"version", "commit", "instance"}
        return response.json()

    return read


def test_version_returns_build_version(version):
    data = version(APP_VERSION="abc123")
    assert data["version"] == "abc123"
    assert data["commit"] is None


def test_commit_is_full_sha_of_build(version):
    data = version(RENDER_GIT_COMMIT=SHA)
    assert data["version"] == SHA[:7]
    assert data["commit"] == SHA


@pytest.mark.parametrize("value", ["", SHA[:7], SHA[:39], SHA + "0", SHA.upper(), f"{SHA}\n", "z" * 40])
def test_commit_is_null_without_full_sha(version, value):
    assert version(RENDER_GIT_COMMIT=value)["commit"] is None


def test_dev_version_does_not_confirm_build(version):
    assert version()["version"] == "dev"
    assert version()["commit"] is None
    data = version(APP_VERSION="dev", RENDER_GIT_COMMIT=SHA)
    assert data["version"] == "dev"
    assert data["commit"] is None


def test_instance_is_stable_within_process(version):
    first = version()["instance"]
    assert str(UUID(first)) == first
    assert version(RENDER_GIT_COMMIT=SHA)["instance"] == first


def test_instance_differs_between_processes():
    command = [sys.executable, "-c", "from app.config import APP_INSTANCE; print(APP_INSTANCE)"]
    values = [
        subprocess.run(command, cwd=API_DIR, capture_output=True, text=True, check=True).stdout.strip()
        for _ in range(2)
    ]
    assert values[0] != values[1]
