import pytest
from conftest import EXAMPLES

from app import passwords


def test_contract_parameters():
    assert passwords.HASH_PATTERN == EXAMPLES["hash_pattern"]
    assert passwords.LOGIN_PATTERN == EXAMPLES["login_pattern"]
    assert passwords.SCRYPT == EXAMPLES["scrypt"]


@pytest.mark.parametrize("example", EXAMPLES["verify"], ids=lambda example: example["name"])
def test_password(example):
    assert passwords.verify_password(example["password"], example["hash"]) is example["valid"]


def test_invalid_hash_skips_scrypt(monkeypatch):
    monkeypatch.setattr(passwords, "_derive", lambda *_: pytest.fail("Неожиданный вызов scrypt"))
    for example in EXAMPLES["rejected_hashes"]:
        assert not passwords.verify_password(EXAMPLES["verify"][0]["password"], example["hash"])


@pytest.mark.parametrize("example", EXAMPLES["logins"], ids=lambda example: example["name"])
def test_normalize_login(example):
    assert passwords.normalize_login(example["input"]) == example["lookup"]
